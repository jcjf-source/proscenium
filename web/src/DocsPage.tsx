import { useEffect, useRef, useState } from 'react';
import type { ApiDoc, ApiLogin, Check } from '../../shared/types.ts';
import { ago, api, plural, upload, useApi } from './api.ts';
import { Method } from './ApiBits.tsx';
import { Problem } from './bits.tsx';

function Addresses({ doc, onSaved }: { doc: ApiDoc; onSaved: () => void }) {
  const saved = doc.hosts.join(', ');
  const [text, setText] = useState(saved);
  const [problem, setProblem] = useState<string | null>(null);
  const save = async () => {
    setProblem(null);
    try { await api(`/api/docs/${doc.id}`, { method: 'PUT', body: JSON.stringify({ hosts: text }) }); onSaved(); } catch (e) { setProblem((e as Error).message); }
  };
  return <form className="addresses" onSubmit={e => { e.preventDefault(); void save(); }}>
    <label className="field">Where this system runs<input value={text} onChange={e => setText(e.target.value)} placeholder="https://api.test.example.com" /></label>
    <button className="button quiet" disabled={text.trim() === saved}>Save</button>
    <p className={problem ? 'error' : 'faint'} role={problem ? 'alert' : undefined}>{problem ?? (saved ? 'Only calls to these addresses are matched to this document. Add your test environment if it isn’t here.' : 'Add the address your tests use for this system, so its calls can be matched to this document.')}</p>
  </form>;
}

/** Whether there's a login for this document's system, and whether it works. Only tried when asked, as repeated wrong logins can lock an account. */
function Login({ doc }: { doc: ApiDoc }) {
  const { data, error } = useApi<ApiLogin[]>('/api/logins');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Pick<Check, 'status' | 'detail' | 'fix'> | null>(null);
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return null;
  const login = data.find(l => l.host && doc.hosts.includes(l.host));
  if (!login) return <section className="login"><h3>Login</h3><p>{data.length ? `None of the logins in .env are for this system’s address. They’re for ${data.map(l => l.host ?? l.name).join(', ')}.` : <>If this system needs a certificate or a username and password, set <code>API_1_URL</code>, <code>API_1_CERT</code>, <code>API_1_USERNAME</code> and <code>API_1_PASSWORD</code> in <code>.env</code>, then restart Proscenium.</>}</p></section>;
  const check = async () => {
    setBusy(true); setResult(null);
    try { setResult(await api(`/api/logins/${login.id}/check`, { method: 'POST' })); } catch (e) { setResult({ status: 'fail', detail: (e as Error).message }); } finally { setBusy(false); }
  };
  return <section className="login">
    <h3>Login</h3>
    <p>{login.name}: {[login.cert && 'certificate', login.username && 'username and password'].filter(Boolean).join(', ') || 'no login'} set in <code>.env</code></p>
    {login.problem && !result && <p className="error">{login.problem}</p>}
    <button className="button quiet" disabled={busy} onClick={() => void check()}>{busy ? 'Checking…' : 'Check connection'}</button>
    {result && <p className={result.status === 'fail' ? 'error' : ''} role="status"><b>{{ ok: 'It works.', warn: 'Check this.', fail: 'It didn’t work.', off: '' }[result.status]}</b> {result.detail} {result.fix}</p>}
  </section>;
}

/** `dropped` holds PDFs dropped anywhere in the app. */
export function DocsPage({ id, dropped, onTaken }: { id?: string; dropped: File[]; onTaken: () => void }) {
  const { data, error, reload } = useApi<ApiDoc[]>('/api/docs');
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [query, setQuery] = useState('');

  const add = async (files: File[]) => {
    const failed: string[] = [];
    setProblems([]);
    for (const f of files) {
      setBusy(f.name);
      try { await upload(`/api/docs?name=${encodeURIComponent(f.name)}`, f, () => {}); } catch (e) { failed.push((e as Error).message); }
    }
    setBusy(null); setProblems(failed); reload();
  };
  useEffect(() => { if (dropped.length) { onTaken(); void add(dropped); } }, [dropped]);
  const remove = async (doc: ApiDoc) => {
    if (!confirm(`Remove “${doc.name}” from Proscenium? Your own copy of the file isn’t affected.`)) return;
    try { await api(`/api/docs/${doc.id}`, { method: 'DELETE' }); if (id === doc.id) location.hash = '#/docs'; reload(); } catch (e) { setProblems([(e as Error).message]); }
  };

  if (error) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!data) return <main className="page" aria-busy="true" />;
  const open = data.find(d => d.id === id) ?? data[0];
  const q = query.trim().toLowerCase();
  const found = open?.operations.filter(o => !q || `${o.method} ${o.path} ${o.title}`.toLowerCase().includes(q)) ?? [];
  return (
    <main className="page">
      <header className="page-head"><h1>API docs</h1><p>Add a PDF that describes a system you want to test. Proscenium lists its endpoints, and when a test calls that system and fails, shows what the PDF says about the call. The files are read on this computer and aren’t sent anywhere.</p></header>
      <input ref={picker} type="file" multiple hidden accept=".pdf,application/pdf" onChange={e => { const files = [...(e.target.files ?? [])]; e.target.value = ''; if (files.length) void add(files); }} />
      {problems.map(p => <p key={p} className="error" role="alert">{p}</p>)}
      {busy && <p className="note" role="status">Reading {busy}…</p>}
      {!data.length ? <button className="drop" disabled={!!busy} onClick={() => picker.current?.click()}><strong>Drop a PDF here, or choose one</strong><span>Works best with one saved from Swagger, ReDoc, Confluence or Word. Expand every section before you save it. Scanned pages can’t be read.</span></button> : <>
        <div className="doc-bar">{data.map(d => <a key={d.id} href={`#/docs/${d.id}`} aria-current={d === open ? 'page' : undefined}>{d.name}</a>)}<button className="button quiet" disabled={!!busy} onClick={() => picker.current?.click()}>Add a PDF</button></div>
        <section className="doc">
          <header><div><h2>{open.title || open.name}</h2><p>{plural(open.operations.length, 'endpoint')} found in {plural(open.pages, 'page')}, added {ago(open.addedAt)}</p></div><input type="search" aria-label="Search endpoints" placeholder="Search endpoints" value={query} onChange={e => setQuery(e.target.value)} /></header>
          {open.warnings.map(w => <p key={w} className="note">{w}</p>)}
          <Addresses key={open.id + open.hosts.join()} doc={open} onSaved={reload} />
          <Login key={`login-${open.id}`} doc={open} />
          <p className="faint">Check this list against the PDF. If endpoints are missing, the layout may be one Proscenium can’t follow.</p>
          <ul>{found.map(o => <li key={o.id}><details><summary><Method name={o.method} /><span><code>{o.path}</code>{o.title && <small>{o.title}</small>}</span><small>Page {o.page}</small></summary>
            {o.statuses.length > 0 && <dl>{o.statuses.map(s => <div key={s.code}><dt>{s.code}</dt><dd>{s.text}</dd></div>)}</dl>}<pre>{o.text}</pre></details></li>)}</ul>
          {!found.length && <p className="faint">No endpoints match “{query.trim()}”.</p>}
          <button className="link danger" onClick={() => void remove(open)}>Remove this document</button>
        </section>
      </>}
    </main>
  );
}
