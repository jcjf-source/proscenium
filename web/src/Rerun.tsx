import { useEffect, useState, type ReactNode } from 'react';
import type { RerunResult, RerunView, TestAddresses } from '../../shared/types.ts';
import { AddressText, TestAddressList } from './Addresses.tsx';
import { ago, api, duration, useApi } from './api.ts';
import { Headline, Mark } from './bits.tsx';
import { Squares } from './Working.tsx';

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

function Setup({ view, onSaved, children }: { view: View; onSaved: () => void; children: ReactNode }) {
  const host = view.failedAt[0], asks = view.setup!.startsWith('Proscenium couldn’t tell how');
  return <details className="rerun-setup"><summary>Rerun this test on this PC</summary>
    <p>{view.setup}</p>
    {asks && <Choice hints={view.hints} onSaved={onSaved} />}
    {asks && view.hints.problem && <p className="faint">Playwright was asked too, but your config couldn’t be loaded without an environment: <code>{view.hints.problem}</code></p>}
    {children}
    {view.environments.length === 0 && <p><a href="#/settings">Open Settings</a>{!view.folder ? ' and fill in the folder to rerun tests from.' : <> instead if they’re chosen some other way.{host && ` This test failed on ${host}.`}</>}</p>}
  </details>;
}

/** The one question that's asked when nothing else says how environments are chosen. */
function Choice({ hints, onSaved }: { hints: View['hints']; onSaved: () => void }) {
  const [variable, setVariable] = useState(''), [names, setNames] = useState(hints.names.join(', ')), [problem, setProblem] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setProblem(null);
    try { await api('/api/reruns/choice', { method: 'PUT', body: JSON.stringify({ variable: variable === '(project)' ? null : variable.trim(), names: names.split(/[,\s]+/).filter(Boolean) }) }); onSaved(); } catch (e) { setProblem((e as Error).message); setBusy(false); }
  };
  return <form className="rerun-choice" onSubmit={e => { e.preventDefault(); void save(); }}>
    <label>What chooses the environment?{hints.variables.length ? <select required value={variable} onChange={e => setVariable(e.target.value)}><option value="" disabled>Choose one</option>{hints.variables.map(v => <option key={v} value={v}>{`The variable ${v}`}</option>)}<option value="(project)">The Playwright project’s name</option></select> : <input required value={variable} placeholder="TEST_ENV" onChange={e => setVariable(e.target.value)} />}<small>{hints.variables.length ? 'These are the variables your Playwright config reads.' : 'The variable your tests read, such as TEST_ENV.'}</small></label>
    <label>Environments<input required value={names} placeholder="sit, uat, preprod" onChange={e => setNames(e.target.value)} /><small>The values it can have, with commas between them.</small></label>
    <button className="button" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
    {problem && <p className="error" role="alert">{problem}</p>}
  </form>;
}

const sources = { playwright: 'your Playwright config', you: 'your answer', build: 'the build this ran in', pipeline: 'the pipeline’s YAML', config: 'your tests’ own files' };

/** Chooses which of the environments found in the pipeline reruns may use. Nothing is allowed until someone says so. */
function Allowed({ found, hints, onSaved, onChange }: { found: NonNullable<View['found']>; hints: View['hints']; onSaved: () => void; onChange: (name: string, allowed: boolean) => Promise<void> }) {
  const on = found.environments.filter(e => e.allowed).map(e => e.name);
  // Starts open when there's something to do, and doesn't close by itself after the first tick.
  const [open, setOpen] = useState(!on.length), [fixing, setFixing] = useState(false);
  const forget = () => void api('/api/reruns/choice', { method: 'PUT', body: 'null' }).then(onSaved);
  const flip = (e: { name: string; allowed: boolean; live: boolean }) => {
    if (!e.allowed && e.live && !confirm(`“${e.name}” looks like a live system. Reruns do everything the test does, for real. Allow them there?`)) return;
    void onChange(e.name, !e.allowed);
  };
  return <details className="rerun-allowed" open={open} onToggle={e => setOpen(e.currentTarget.open)}><summary>Where reruns are allowed</summary>
    <p className="faint">{found.source === 'you' ? 'These come from your answer.' : `Found in ${sources[found.source]}.`} Reruns do everything the test does, so only tick places where that’s safe.</p>
    <ul className="ticks">{found.environments.map(e => <li key={e.name}><label><input type="checkbox" checked={e.allowed} onChange={() => flip(e)} />{e.name}{e.name === found.failedIn && <small>where this test failed</small>}{e.live && <small>looks live</small>}</label></li>)}</ul>
    {fixing ? <Choice hints={hints} onSaved={() => { setFixing(false); onSaved(); }} /> : <p className="faint">Not right? <button className="link" onClick={() => setFixing(true)}>Say how they’re chosen</button>{found.source === 'you' && <> or <button className="link" onClick={forget}>let Proscenium work it out</button></>}</p>}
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
  const looking = data?.status === 'ok' && data.looking;
  useEffect(() => {
    if (!looking) return;
    const timer = setInterval(reload, 2000);
    return () => clearInterval(timer);
  }, [looking]);
  const target = data?.status === 'ok' && data.folder ? picked ?? data.chosen : null;
  const addresses = useApi<TestAddresses>(data?.status === 'ok' && data.folder && !looking ? `/api/tests/${testId}/addresses${target ? `?environment=${encodeURIComponent(target)}` : ''}` : null);
  if (error) return <p className="error">{error}</p>;
  if (!data || data.status === 'off') return null;
  if (data.setup) return <Setup view={data} onSaved={reload}>{data.folder && <TestAddressList data={addresses.data} error={addresses.error} />}</Setup>;

  const send = async (method: 'POST' | 'DELETE', body?: object) => {
    setProblem(null);
    try { await api(`/api/tests/${testId}/rerun`, { method, body: body && JSON.stringify(body) }); setNow(Date.now()); } catch (e) { setProblem((e as Error).message); }
    reload();
  };
  const { environments, failedAt, chosen, code, found } = data;
  const allow = async (name: string, allowed: boolean) => {
    setProblem(null);
    // Only this one is sent, so ticking several quickly doesn't undo any.
    try { await api('/api/reruns/environments', { method: 'PUT', body: JSON.stringify({ names: allowed ? [name] : [], seen: [name] }) }); addresses.reload(); } catch (e) { setProblem((e as Error).message); }
    reload();
  };
  const blocked = found?.environments.find(e => e.name === found.failedIn && !e.allowed);
  const label = (e: View['environments'][number]) => `${e.name}${e.variant ? ` (${e.variant})` : ''}`;
  const choice = environments.find(e => e.id === (picked ?? chosen));
  const failedIn = environments.find(e => e.id === chosen);
  const mine = running?.testId === testId;
  const older = data.results.slice(1);
  return (
    <section className="rerun">
      <h2>Rerun on this PC</h2>
      {mine ? <>
        <div className="rerun-bar"><p className="waiting"><Squares /><span role="status">Running on {running.environment}…</span> {duration(Math.max(0, now - running.startedAt))}</p><button className="button quiet" onClick={() => void send('DELETE')}>Stop</button></div>
        {running.lines.length > 0 && <pre>{running.lines.join('\n')}</pre>}
      </> : <>
        {environments.length > 0 && <form className="rerun-bar" onSubmit={e => { e.preventDefault(); if (choice) void send('POST', { environment: choice.id, headed }); }}>
          <label>Environment <select value={choice?.id ?? ''} onChange={e => setPicked(e.target.value)}>{!choice && <option value="" disabled>Choose one</option>}{environments.map(e => <option key={e.id} value={e.id}>{label(e)}{e.id === chosen ? ' (where it failed)' : ''}</option>)}</select></label>
          <label className="tick"><input type="checkbox" checked={headed} onChange={e => setHeaded(e.target.checked)} /> Show the browser</label>
          <button className="button" disabled={!choice || !!running}>Rerun this test</button>
        </form>}
        {choice && addresses.data?.base && <p className="goes-to">Goes to <AddressText address={addresses.data.base} /></p>}
        {choice && choice.uses.length > 0 && <p className="faint">Runs with {choice.uses.map((u, i) => <span key={u.name}>{i > 0 && ', '}<code>{u.name}{u.value !== null && `=${u.value}`}</code></span>)}, from {sources[found!.source]}.</p>}
        {choice?.project && <p className="faint">Runs the Playwright project <code>{choice.project}</code>.</p>}
        {choice && choice.missing.length > 0 && <p className="note">The pipeline also sets {choice.missing.join(', ')}, but Proscenium can’t see the value. If your tests need it, add {choice.missing.length === 1 ? 'it' : 'them'} as extra variables for reruns in <a href="#/settings">Settings</a>.</p>}
        {running && <p className="faint">Another test is being rerun. This one can start when it finishes.</p>}
        {blocked && <p className="note">This test failed on {blocked.name}, where reruns aren’t allowed yet. Tick it below to run the test there.</p>}
        {!failedIn && !blocked && !looking && environments.length > 0 && <p className="note">{found?.failedIn ? `This test failed on ${found.failedIn}. The pipeline runs it there in more than one way, so choose one.` : failedAt.length && !found ? `This test failed against ${failedAt[0]}, which isn’t one of the environments in Settings. Add it there to rerun the test in the same place.` : 'Proscenium can’t tell which environment this test failed in, so choose one.'}</p>}
        {failedIn && choice && choice !== failedIn && <p className="note">This test failed on {label(failedIn)}. You’re about to run it on {label(choice)}.</p>}
        {code?.failedOn && <p className="note">Your copy of the tests is at a different version ({code.revision}) from the one that failed ({code.failedOn}).</p>}
        {looking ? <p className="faint waiting" role="status"><Squares />{found ? 'Working out where this test failed…' : 'Asking Playwright which environments your tests have…'}</p> : <TestAddressList data={addresses.data} error={addresses.error} />}
        {found && <Allowed found={found} hints={data.hints} onSaved={() => { addresses.reload(); reload(); }} onChange={allow} />}
        <p className="faint">Runs for real, so anything the test creates or changes will stay. Uses your tests in {data.folder}{code && `, ${[code.branch && `branch ${code.branch}`, code.changed && 'with changes you haven’t committed'].filter(Boolean).join(', ')}`}.</p>
      </>}
      {problem && <p className="error" role="alert">{problem}</p>}
      {!mine && data.problem && <div className="error" role="alert"><p>{data.problem.message}</p>{data.problem.output && <details><summary>What Playwright said</summary><pre>{data.problem.output}</pre></details>}</div>}
      {!mine && data.results.length > 0 && <ul className="rerun-results"><Result result={data.results[0]} failedOn={failedIn?.name} /></ul>}
      {!mine && older.length > 0 && <details><summary>Earlier reruns ({older.length})</summary><ul className="rerun-results">{older.map(r => <Result key={r.runId} result={r} failedOn={failedIn?.name} />)}</ul></details>}
    </section>
  );
}
