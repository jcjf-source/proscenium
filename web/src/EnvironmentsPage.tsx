import { useState } from 'react';
import type { AddressBook } from '../../shared/types.ts';
import { plural, useApi } from './api.ts';
import { AddressRow } from './Addresses.tsx';
import { Problem } from './bits.tsx';
import { Working } from './Working.tsx';

type Environment = AddressBook['environments'][number];

function Card({ environment: e }: { environment: Environment }) {
  // Browsers usually share an address, so it's only shown once.
  const bases = new Map<string, { base: NonNullable<Environment['projects'][number]['base']>; names: string[] }>();
  const without = e.projects.filter(p => !p.base).map(p => p.name).filter(Boolean);
  for (const p of e.projects) if (p.base) { const b = bases.get(p.base.text) ?? { base: p.base, names: [] }; if (p.name) b.names.push(p.name); bases.set(p.base.text, b); }
  return <section className="environment">
    <h2>{e.name}{e.variant && <small>{e.variant}</small>}</h2>
    {e.problem ? <p className="error">{e.problem}</p> : <>
      {bases.size > 0 ? <ul>{[...bases.values()].map(b => <AddressRow key={b.base.text} address={b.base} note={b.names.length > 4 ? plural(b.names.length, 'project') : b.names.join(', ')} />)}</ul> : <p className="faint">Your Playwright config doesn’t set a base address here.</p>}
      {bases.size > 0 && without.length > 0 && <p className="faint">There’s no base address for {without.join(', ')}.</p>}
      {e.others.length > 0 && <><h3>Other addresses its tests use</h3><ul>{e.others.map(o => <AddressRow key={o.address.host} address={o.address} note={plural(o.tests, 'test')} />)}</ul></>}
    </>}
    {e.notes.length > 0 && <details className="address-notes"><summary>What couldn’t be followed ({e.notes.length})</summary><ul>{e.notes.map(n => <li key={n}>{n}</li>)}</ul></details>}
  </section>;
}

export function EnvironmentsPage() {
  const [tries, setTries] = useState(0);
  const { data, error, reload } = useApi<AddressBook>(`/api/addresses${tries ? `?fresh=1&try=${tries}` : ''}`);
  return (
    <main className="page environments">
      <header className="page-head split"><div><h1>Environments</h1><p>The addresses your tests use in each environment, and how your code puts them together. Open one to see each step.</p></div>
        <div><button className="button quiet" disabled={!data && !error} onClick={() => setTries(n => n + 1)}>Check again</button></div></header>
      {error && <Problem message={error} retry={reload} />}
      {!data && !error && <Working key={tries} title="Working out your environments" detail="Loading your Playwright config and reading your tests. This can take a minute the first time, and none of them are run." />}
      {data?.setup && <p className="note">{data.setup} <a href="#/settings">Open Settings</a></p>}
      {data?.environments.map((e, i) => <Card key={i} environment={e} />)}
      {data && !data.setup && !data.environments.length && !data.waiting.length && <p className="note">Proscenium couldn’t find any environments in your tests. You can list them in <a href="#/settings">Settings</a>.</p>}
      {data && data.waiting.length > 0 && <p className="note">Not looked into: {data.waiting.join(', ')}. Finding the addresses loads your Playwright config, which runs your own code, so it’s only done where you’ve allowed reruns. You can allow them on any failing test’s page.</p>}
      {data && data.environments.some(e => !e.problem) && <p className="faint">Read from {plural(data.tests, 'test')} in {data.folder}. No tests were run.</p>}
    </main>
  );
}
