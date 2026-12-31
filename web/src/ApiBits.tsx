import type { TestApi, TestCall } from '../../shared/types.ts';
import { duration, plural, useApi } from './api.ts';

const where = (url: string) => { try { const u = new URL(url); return u.pathname + u.search; } catch { return url; } };
const host = (url: string) => { try { return new URL(url).host; } catch { return ''; } };
const result = (c: TestCall) => (c.status ? `returned ${c.status}` : c.failure ? 'didn’t get an answer' : 'has no recorded answer');
const pretty = (s: string) => { try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; } };

export function Method({ name }: { name: string }) { return name ? <code className="method">{name}</code> : null; }

function DocsSay({ call }: { call: TestCall }) {
  // Calls to systems without a document have nothing to add.
  if (!call.doc) return null;
  const { doc: { id, name, operation, says }, status } = call;
  if (!operation) return <p>This went to the system described in <a href={`#/docs/${id}`}>{name}</a>, but that document doesn’t mention this call.</p>;
  return <>
    <p><b>{operation.title || `${operation.method} ${operation.path}`}</b> <a href={`#/docs/${id}`}>{name}, page {operation.page}</a></p>
    {status !== null && (says ? <p>The docs say {status} means: {says}</p> : status >= 400 && <p>{operation.statuses.length ? `The docs don’t list ${status} for this call. They list ${operation.statuses.map(s => s.code).join(', ')}.` : `The docs don’t say what ${status} means for this call.`}</p>)}
    <details><summary>What the docs say about this call</summary><pre>{operation.text}</pre></details>
  </>;
}

function Suspect({ call }: { call: TestCall }) {
  return <li>
    <h3><Method name={call.method} /> <code>{where(call.url)}</code> {result(call)}</h3>
    <p className="faint">{[host(call.url), call.kind === 'page' ? 'called by the page' : 'called by the test', call.durationMs !== null && `took ${duration(call.durationMs)}`, call.failure].filter(Boolean).join(' · ')}</p>
    {call.mocked && <p>The test made up this answer itself, so the real API wasn’t involved.</p>}
    <DocsSay call={call} />
    {call.responseBody && <details><summary>Response</summary><pre>{pretty(call.responseBody)}</pre></details>}
    {call.requestBody && <details><summary>What was sent</summary><pre>{pretty(call.requestBody)}</pre></details>}
    {call.traceIds.length > 0 && <details><summary>IDs for finding this call in your logs</summary><ul className="ids">{call.traceIds.map(t => <li key={t.header + t.value}>{t.header}: <code>{t.value}</code></li>)}</ul></details>}
  </li>;
}

/** The API calls an attempt made, starting with those that look responsible for the failure. */
export function ApiCalls({ testId, retry }: { testId: number; retry: number }) {
  const { data } = useApi<TestApi>(`/api/tests/${testId}/calls?retry=${retry}`);
  if (!data || (!data.calls.length && !data.problem)) return null;
  const suspects = data.calls.filter(c => c.suspect);
  const others = data.calls.filter(c => !c.suspect);
  return (
    <section className="api-calls">
      <header><h2>API calls</h2>{data.from === 'error' && <small>From the error message, as there’s no trace</small>}</header>
      {data.problem && <p className="faint">{data.problem}</p>}
      {suspects.length > 0 ? <ul className="suspects">{suspects.map((c, i) => <Suspect key={i} call={c} />)}</ul> : data.from === 'trace' && <p className="faint">None of the API calls in the trace stand out as the reason for this result.</p>}
      {others.length > 0 && <details className="other-calls"><summary>{suspects.length ? plural(others.length, 'other call') : plural(others.length, 'call')}</summary>
        <table><thead><tr><th>Call</th><th>In the docs</th><th className="num">Status</th><th className="num">Time</th></tr></thead><tbody>{others.map((c, i) => <tr key={i}><td><Method name={c.method} /> <code title={c.url}>{where(c.url)}</code></td><td>{c.doc && <a href={`#/docs/${c.doc.id}`}>{c.doc.operation ? c.doc.operation.title || c.doc.operation.path : 'Not mentioned'}</a>}</td><td className="num">{c.status ?? 'None'}{c.mocked && <small> made up by the test</small>}</td><td className="num">{c.durationMs === null ? '' : duration(c.durationMs)}</td></tr>)}</tbody></table>
        {data.truncated && <p className="faint">This trace has more calls than Proscenium lists.</p>}
      </details>}
    </section>
  );
}
