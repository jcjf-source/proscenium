import { useEffect, useMemo, useState } from 'react';
import type { Rulebook } from '../../shared/types.ts';
import { api, plural, useApi } from './api.ts';
import { Problem } from './bits.tsx';
import { longDate, RuleCard, today } from './RuleBits.tsx';

export function RulesPage({ area }: { area?: string }) {
  const { data, error, reload } = useApi<Rulebook>('/api/rules');
  const [query, setQuery] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = !!data;
  useEffect(() => { if (ready && area) document.getElementById(`area-${area}`)?.scrollIntoView(); }, [ready, area]);

  const areas = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!data || !q) return data?.areas ?? [];
    return data.areas.flatMap(a => {
      if (a.name.toLowerCase().includes(q)) return [a];
      const rules = a.rules.filter(r => `${r.title} ${r.text} ${r.figures.map(f => `${f.name} ${f.periods.map(p => p.text).join(' ')}`).join(' ')}`.toLowerCase().includes(q));
      return rules.length ? [{ ...a, rules }] : [];
    });
  }, [data, query]);

  if (error) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!data) return <main className="page" aria-busy="true" />;
  const date = today();
  const { own, checked } = data;
  const coming = data.changes.filter(c => c.on > date);
  // Most figures change with the tax year, so a new one makes the last check too old to rely on.
  const newYear = `${checked.slice(5) < '04-06' ? checked.slice(0, 4) : Number(checked.slice(0, 4)) + 1}-04-06`;
  const start = async () => {
    setBusy(true); setProblem(null);
    try { await api('/api/rules/starter', { method: 'POST' }); reload(); } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <main className="page">
      <header className="page-head">
        <h1>Rules</h1>
        <p>What Proscenium knows about UK investment platforms. It looks for these topics in the names and errors of failing tests, and compares the amounts they expect with the figures here.</p>
        <p>This is a guide for testing, not compliance advice. It was last checked against the official sources on {longDate(checked)}, and can’t tell you that a platform follows the rules.</p>
      </header>
      {date >= newYear && <p className="note" role="status">A new tax year has started since these rules were checked, so some may be out of date. Look for a newer version of Proscenium on the <a href="#/connections">Connections</a> page.</p>}

      <div className="rules-top">
        {coming.length > 0 && <section><h2>Coming up</h2><ul className="coming">{coming.map(c => <li key={c.on + c.text}><span>{c.label}</span><div>{c.text}{c.planned && <small>Announced, but not yet law when last checked</small>}</div></li>)}</ul></section>}
        <section><h2>Your own rules</h2>
          <p>Add your platform’s fees, cut-off times and product rules in a file on this computer. Failing tests are matched to them in the same way.</p>
          {own.problems.map(p => <p key={p} className="error" role="alert">{p}</p>)}
          {own.exists ? <><p>{plural(own.count, 'rule')} in use from <code>{own.path}</code></p><button className="button quiet" onClick={reload}>Read the file again</button></>
            : own.path && <><p>Nothing here yet. A starter file has two examples to change, and will be saved as <code>{own.path}</code></p><button className="button" disabled={busy} onClick={() => void start()}>Make a starter file</button></>}
          {problem && <p className="error" role="alert">{problem}</p>}
        </section>
      </div>

      <div className="rules-body">
        <nav aria-label="Areas">
          <input type="search" aria-label="Search rules" placeholder="Search rules" value={query} onChange={e => setQuery(e.target.value)} />
          {areas.map(a => <a key={a.id} href={`#/rules/${a.id}`} aria-current={a.id === area ? 'true' : undefined} onClick={() => document.getElementById(`area-${a.id}`)?.scrollIntoView()}>{a.name}</a>)}
        </nav>
        <div>
          {areas.map(a => <section key={a.id} id={`area-${a.id}`}><h2>{a.name}</h2><p>{a.why}</p><div className="rule-list">{a.rules.map(r => <RuleCard key={r.id} rule={r} date={date} />)}</div></section>)}
          {!areas.length && <p className="faint">No rules match “{query.trim()}”.</p>}
        </div>
      </div>
    </main>
  );
}
