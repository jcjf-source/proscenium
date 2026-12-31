import { useEffect, useState, type ReactNode } from 'react';
import type { DocCoverage, EndpointCoverage, Finding, FindingKind, SuiteScan, SuiteTest } from '../../shared/types.ts';
import { ago, api, plural, useApi, when } from './api.ts';
import { Method } from './ApiBits.tsx';
import { Mark, Problem } from './bits.tsx';
import { Working } from './Working.tsx';

type Done = Extract<SuiteScan, { status: 'done' }>;
const name = (t: SuiteTest) => [...t.path, t.title].join(' › ');
const folder = (t: SuiteTest) => t.file.split('/').slice(0, -1).join('/') || 'Top folder';

/** In the order they're worth looking at. */
const kinds: [FindingKind, string, string][] = [
  ['only', 'Tests left on “only”', 'test.only makes Playwright leave out every other test. It’s usually left in by accident.'],
  ['unawaited', 'Checks that aren’t waited for', 'These checks are missing “await”, so the test can pass before they’ve finished.'],
  ['unchecked', 'Tests that check nothing', 'No check was found in the test or the helpers it uses, so it only fails if a step breaks. Checks in hooks and fixtures don’t count.'],
  ['flaky', 'Flaky tests', 'These passed only after a retry in at least one of your imported runs. Beside each is anything in its code that often causes that.'],
  ['wait', 'Fixed waits', 'A set wait is either too short on a slow day or wastes time on a fast one. Waiting for something on the page is more reliable.'],
  ['selector', 'Fragile selectors', 'These are likely to break when the page’s layout changes. Finding things by role, label or test ID lasts longer.'],
  ['skipped', 'Skipped tests', 'Tests that don’t run, or only run in some cases.'],
  ['unseen', 'Tests missing from your imported runs', 'They may be new or renamed, or no pipeline you’ve imported from runs them.'],
  ['duplicate', 'Tests with the same steps', 'Some may be copies. Ones that differ only in their values could be a single test with a list of values.'],
  ['unused', 'Helpers nothing uses', 'Nothing else in the tests’ folder mentions these by name. Check that nothing outside it does before you delete one.'],
];

/** Shows a long list a part at a time. */
function Some<T>({ items, first = 30, render }: { items: T[]; first?: number; render: (item: T, i: number) => ReactNode }) {
  const [shown, setShown] = useState(first);
  return <><ul className="suite-list">{items.slice(0, shown).map(render)}</ul>{items.length > shown && <button className="button quiet" onClick={() => setShown(n => n + 100)}>Show {Math.min(100, items.length - shown)} more of {(items.length - shown).toLocaleString('en')}</button>}</>;
}

function TestNames({ scan, ids }: { scan: Done; ids: number[] }) {
  return <Some items={ids} first={12} render={i => { const t = scan.tests[i]; return <li key={i} className="test-name"><span>{t.last ? <a href={`#/tests/${t.last.testId}`}>{name(t)}</a> : name(t)}</span><small>{t.file}:{t.line}</small></li>; }} />;
}

const Chevron = () => <svg className="chevron" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M5 2.500l4.500 4.500L5 11.500" /></svg>;

function Item({ scan, finding: f }: { scan: Done; finding: Finding }) {
  const own = f.tests.length === 1 && scan.tests[f.tests[0]], single = own && !f.code && own.file === f.file;
  // A row about one test is named after it, so there's nothing to open.
  const [text, why] = f.text.split('  '), title = single ? name(own) : text, reason = single && title !== text ? text : why;
  const row = <><span className="what">{f.code ? <code>{title}</code> : single && own.last ? <a href={`#/tests/${own.last.testId}`}>{title}</a> : title}{reason && <small>{reason}</small>}</span><small className="where">{f.file}:{f.line}</small></>;
  if (!f.tests.length || single || (own && own.file === f.file && own.line === f.line)) return <li className="finding">{row}</li>;
  return <li><details><summary className="finding">{row}<small className="count">{plural(f.tests.length, 'test')} <Chevron /></small></summary><TestNames scan={scan} ids={f.tests} /></details></li>;
}

function Findings({ scan }: { scan: Done }) {
  const found = kinds.filter(([k]) => scan.findings[k].length);
  const affected = (list: Finding[]) => new Set(list.flatMap(f => f.tests)).size;
  const flaky = scan.findings.flaky, helped = flaky.filter(f => !f.text.endsWith('nothing in the code stands out')).length;
  if (!found.length) return <p className="note">Nothing stood out in {plural(scan.tests.length, 'test')}.</p>;
  return <div className="findings">{found.map(([kind, title, about]) => { const list = scan.findings[kind], n = affected(list); return <details key={kind}><summary><h2><Chevron />{title}</h2><span>{['wait', 'selector', 'unawaited'].includes(kind) ? `${plural(list.length, 'place')}, ${n ? `in ${plural(n, 'test')}` : 'not reached by any test'}` : kind === 'unused' ? list.length.toLocaleString('en') : plural(n, 'test')}</span></summary>
    <p>{about}{kind === 'flaky' && helped > 0 && ` ${helped === flaky.length ? 'All of them have' : `${helped} of ${flaky.length} ${helped === 1 ? 'has' : 'have'}`} something to look at.`}{kind === 'unseen' && ` Compared with your ${scan.runs === 1 ? 'one imported run' : `${scan.runs} most recent runs, since ${when(scan.since!)}`}.`}</p>
    <Some items={list} render={(f, i) => <Item key={i} scan={scan} finding={f} />} /></details>; })}</div>;
}

const states = { runs: null, skipped: 'Skipped', sometimes: 'Skipped in some cases' };
function Tests({ scan }: { scan: Done }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase(), found = scan.tests.filter(t => !q || `${t.file} ${name(t)}`.toLowerCase().includes(q));
  const groups = new Map<string, SuiteTest[]>(), flat = new Set(scan.tests.map(folder)).size === 1;
  for (const t of found) { const key = flat ? t.file : folder(t); const list = groups.get(key); if (list) list.push(t); else groups.set(key, [t]); }
  return <>
    <input className="find" type="search" aria-label="Search tests" placeholder="Search tests and files" value={query} onChange={e => setQuery(e.target.value)} />
    {!found.length && <p className="faint">No tests match “{query.trim()}”.</p>}
    <div className="findings" key={q}>{[...groups].map(([dir, tests]) => <details key={dir} open={!!q || groups.size === 1}><summary><h2><Chevron />{dir}</h2><span>{plural(tests.length, 'test')}</span></summary>
      <Some items={tests} render={(t, i) => <li key={i} className="finding suite-test">{t.last ? <Mark outcome={t.last.outcome} /> : <span className="no-mark" />}<span className="what">{t.last ? <a href={`#/tests/${t.last.testId}`}>{name(t)}</a> : name(t)}{states[t.state] && <small>{states[t.state]}</small>}</span><small className="where">{t.file.split('/').pop()}:{t.line}</small></li>} /></details>)}</div>
    {scan.runs > 0 && found.some(t => t.last) && <p className="faint">The marks show each test’s latest imported result.</p>}
  </>;
}

const isCalled = (e: EndpointCoverage) => e.tests.length > 0 || e.recorded > 0;
function Endpoint({ scan, endpoint: e }: { scan: Done; endpoint: EndpointCoverage }) {
  const ids = [...e.tests, ...e.skipped];
  const said = [e.tests.length > 0 && plural(e.tests.length, 'test'), e.recorded > 0 && `${plural(e.recorded, 'recorded test')}`, !isCalled(e) && e.skipped.length > 0 && 'only skipped tests'].filter(Boolean).join(', ') || 'Not called';
  const row = <><Method name={e.method} /><span className="what"><code>{e.path}</code>{e.title && <small>{e.title}</small>}</span><small className={isCalled(e) ? 'count' : 'count none'}>{said}{ids.length > 0 && <> <Chevron /></>}</small></>;
  return <li>{ids.length ? <details><summary className="finding endpoint">{row}</summary><TestNames scan={scan} ids={ids} /></details> : <div className="finding endpoint">{row}</div>}</li>;
}

function Doc({ scan, doc }: { scan: Done; doc: DocCoverage }) {
  const [only, setOnly] = useState<'all' | 'missing'>('missing');
  const called = doc.endpoints.filter(isCalled).length, missing = doc.endpoints.length - called, percent = doc.endpoints.length ? Math.floor((called / doc.endpoints.length) * 100) : 0;
  const shown = only === 'all' || !missing ? doc.endpoints : doc.endpoints.filter(e => !isCalled(e));
  return <section className="coverage">
    <header><h2>{doc.name}</h2><a href={`#/docs/${doc.id}`}>Open document</a></header>
    <p className="coverage-sum"><strong>{percent}%</strong> {called} of {plural(doc.endpoints.length, 'endpoint')} called by your tests</p>
    <div className="meter" aria-hidden="true"><i style={{ width: `${percent}%` }} /></div>
    {doc.elsewhere.map(e => <p key={e.host} className="note">{plural(e.calls, 'call')} to {e.host} {e.calls === 1 ? 'fits' : 'fit'} this document, but {e.calls === 1 ? 'isn’t' : 'aren’t'} counted because that address isn’t listed for it. If it’s the same system, <a href={`#/docs/${doc.id}`}>add the address</a>.</p>)}
    {missing > 0 && called > 0 && <div className="chips" role="group" aria-label="Endpoints to show"><button aria-pressed={only === 'missing'} onClick={() => setOnly('missing')}>Not called ({missing})</button><button aria-pressed={only === 'all'} onClick={() => setOnly('all')}>All ({doc.endpoints.length})</button></div>}
    <Some key={only} items={shown} render={(e, i) => <Endpoint key={i} scan={scan} endpoint={e} />} />
  </section>;
}

function Coverage({ scan }: { scan: Done }) {
  return <>
    {!scan.docs.length && <p className="note">Add your system’s API document on the <a href="#/docs">API docs</a> page to see which of its endpoints your tests don’t call.</p>}
    {scan.docs.map(d => <Doc key={d.id} scan={scan} doc={d} />)}
    {scan.others.length > 0 && <section className="coverage"><header><h2>{scan.docs.length ? 'Calls that aren’t in a document' : 'API calls your tests make'}</h2></header>
      <Some items={scan.others} render={(o, i) => <li key={i}><details><summary className="finding endpoint"><Method name={o.method ?? ''} /><span className="what"><code>{o.text}</code></span><small className="count">{plural(o.tests.length, 'test')} <Chevron /></small></summary><TestNames scan={scan} ids={o.tests} /></details></li>} /></section>}
    {!scan.docs.length && !scan.others.length && <p className="faint">No API calls were found in your tests’ code.</p>}
    <p className="faint">A call shows that a test uses an endpoint, not how well it’s tested. {scan.docs.length > 0 && (scan.traces ? `Calls your app’s pages make are only seen in recorded traces. ${plural(scan.traces, 'trace')} from your imported runs ${scan.traces === 1 ? 'was' : 'were'} read. ` : 'Calls your app’s pages make are only seen in recorded traces, and your imported runs have none. ')}{scan.unclear > 0 && `${plural(scan.unclear, 'call')} couldn’t be placed, as the address is only known when the test runs.`}</p>
  </>;
}

/** Which Playwright config is used, and the environment it's loaded with. Only shown when there's a choice. */
function Choices({ scan, busy, choose }: { scan: Done; busy: boolean; choose: (config: string, environment: string) => void }) {
  if (scan.configs.length < 2 && !scan.environments.length) return null;
  return <div className="suite-choices">
    {scan.configs.length > 1 && <label>Playwright config <select disabled={busy} value={scan.config} onChange={e => choose(e.target.value, scan.environment ?? 'none')}>{scan.configs.map(c => <option key={c}>{c}</option>)}</select></label>}
    {scan.environments.length > 0 && <label>Set up for <select disabled={busy} value={scan.environment ?? 'none'} onChange={e => choose(scan.config, e.target.value)}><option value="none">No environment</option>{scan.environments.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select></label>}
  </div>;
}

/** How far a scan has got. It carries on if the page is closed. */
function Progress({ scan }: { scan: Extract<SuiteScan, { status: 'scanning' }> | null }) {
  if (!scan || scan.asking) return <Working title="Asking Playwright for your tests" detail="This can take a minute or two for a big suite. None of them are run, and you can use other pages while you wait." since={scan?.since} />;
  const part = scan.total ? scan.done / scan.total : 0;
  return <Working title={part < 1 ? 'Reading your tests’ code' : 'Putting it all together'} detail={part < 1 ? 'Looking for things worth fixing, and the API calls they make.' : 'Comparing it with your imported runs.'} value={part < 1 ? part : null} since={scan.since} />;
}

export function SuitePage({ tab = '' }: { tab?: string }) {
  const [tries, setTries] = useState(0);
  const [scan, setScan] = useState<Done | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const { data, error, reload } = useApi<SuiteScan>(`/api/suite${tries ? `?fresh=1&try=${tries}` : ''}`);
  // Only the first request asks for a new scan. The rest see how it's getting on.
  const progress = useApi<SuiteScan>(data?.status === 'scanning' ? '/api/suite' : null);
  const now = data?.status === 'scanning' ? progress.data ?? data : data;
  useEffect(() => {
    if (now?.status === 'done') setScan(now);
    if (now?.status !== 'scanning') return;
    const timer = setTimeout(progress.reload, 500);
    return () => clearTimeout(timer);
  }, [now]);
  const choose = async (config: string, environment: string) => {
    setRefused(null);
    try { await api('/api/suite', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config, environment }) }); setTries(n => n + 1); } catch (e) { setRefused((e as Error).message); }
  };
  const failed = refused ?? error ?? progress.error, busy = !failed && (!now || now.status === 'scanning');
  const tabs: [string, string][] = scan ? [['', 'Worth a look'], ['tests', `All tests (${scan.tests.length.toLocaleString('en')})`], ['api', 'API coverage']] : [];
  const skipped = scan?.tests.filter(t => t.state === 'skipped').length ?? 0;
  return (
    <main className="page suite">
      <header className="page-head split"><div><h1>Test suite</h1><p>{scan ? `${plural(scan.tests.length, 'test')} in ${plural(scan.files, 'file')}${skipped ? `, ${skipped.toLocaleString('en')} of them skipped` : ''}. Read ${ago(scan.at)} from ${scan.folder}.` : 'What’s in your tests, what’s worth fixing, and which API endpoints they call.'}</p></div>
        <div><button className="button quiet" disabled={busy} onClick={() => setTries(n => n + 1)}>{busy && scan ? 'Scanning…' : 'Scan again'}</button></div></header>
      {failed && <Problem message={failed} retry={() => { reload(); progress.reload(); }} />}
      {now?.status === 'setup' && <p className="note">{now.message} <a href="#/settings">Open Settings</a></p>}
      {busy && <Progress scan={now?.status === 'scanning' ? now : null} />}
      {scan && now?.status !== 'setup' && <Choices scan={scan} busy={busy} choose={(c, e) => void choose(c, e)} />}
      {scan && now?.status !== 'setup' && !scan.listed && <div className="note"><p>Playwright couldn’t list your tests, so {scan.tests.length ? 'these come from reading the code, and some may be missing' : 'Proscenium tried reading the code instead'}.{scan.environments.length > 0 && ' If your config needs an environment, choose one above.'}</p>{scan.problem && <p>Reason: <code>{scan.problem}</code>{/^(?:Error: )?Cannot find (?:module|package)/.test(scan.problem) && ' Try “npm install” in that folder, then scan again.'}</p>}</div>}
      {scan && now?.status !== 'setup' && !scan.tests.length && <p className="note">No Playwright tests were found in {scan.folder}. If they’re somewhere else, change the folder in <a href="#/settings">Settings</a>.</p>}
      {scan && now?.status !== 'setup' && scan.tests.length > 0 && <>
        <nav className="doc-bar" aria-label="Test suite">{tabs.map(([id, label]) => <a key={id} href={`#/suite${id && `/${id}`}`} aria-current={tab === id ? 'page' : undefined}>{label}</a>)}</nav>
        {tab === 'tests' ? <Tests scan={scan} /> : tab === 'api' ? <Coverage scan={scan} /> : <Findings scan={scan} />}
        {tab !== 'api' && scan.unknown > 0 && <p className="faint">{plural(scan.unknown, 'test')} in your latest run {scan.unknown === 1 ? 'wasn’t' : 'weren’t'} found in this copy of the code. {scan.unknown === 1 ? 'It' : 'They'} may have been renamed or removed, or be made in a way Proscenium can’t follow.</p>}
        {!tab && scan.notes.map(n => <p key={n} className="faint">{n}</p>)}
      </>}
    </main>
  );
}
