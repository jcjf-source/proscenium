import type { Check } from '../../shared/types.ts';
import { useApi } from './api.ts';
import { Problem } from './bits.tsx';
import { VersionInfo, type Updates } from './Updates.tsx';

const words = { ok: 'Working', warn: 'Check this', fail: 'Needs fixing', off: 'Not set up' };

export function ConnectionsPage({ updates, onUpdate }: { updates: Updates; onUpdate: () => void }) {
  const { data, error, reload } = useApi<Check[]>('/api/doctor');
  const groups = [...new Set(data?.map(c => c.group))];
  return (
    <main className="page connections">
      <header className="page-head split"><div><h1>Connections</h1><p>Whether each of your settings works.</p></div><div><a className="button quiet" href="#/environments">See environments</a><a className="button" href="#/settings">Edit settings</a></div></header>
      {error && <Problem message={error} retry={reload} />}
      {!data && !error && <p className="faint" role="status">Checking connections…</p>}
      {groups.map(g => <section key={g}><h2>{g}</h2><ul>{data!.filter(c => c.group === g).map(c => (
        <li key={c.id} className={c.status}><StatusIcon status={c.status} /><div><strong>{c.label}</strong><p>{c.detail}</p>{c.fix && <p className="fix">{c.fix}</p>}</div><span>{words[c.status]}</span></li>))}</ul></section>)}
      {data && <button className="button quiet" onClick={reload}>Check again</button>}
      <VersionInfo updates={updates} onOpen={onUpdate} />
    </main>
  );
}

function StatusIcon({ status }: { status: Check['status'] }) {
  return <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true" className="status-icon">
    {status === 'ok' && <><circle cx="11" cy="11" r="9" className="solid" /><path d="M7 11.500l2.800 2.800L15.200 8.500" /></>}
    {status === 'warn' && <><circle cx="11" cy="11" r="9" className="solid" /><path d="M11 6.500v5.500m0 3.200v.1" /></>}
    {status === 'fail' && <><circle cx="11" cy="11" r="9" className="solid" /><path d="M7.800 7.800l6.400 6.400m0-6.400l-6.400 6.400" /></>}
    {status === 'off' && <circle cx="11" cy="11" r="8" className="hollow" />}
  </svg>;
}
