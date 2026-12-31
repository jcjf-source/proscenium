import type { Address, AddressPart, TestAddresses } from '../../shared/types.ts';
import { plural } from './api.ts';
import { Squares } from './Working.tsx';

const words = (p: AddressPart) => (p.kind === 'hidden' ? 'hidden' : p.kind === 'unknown' ? `{${p.name}}` : p.text);
const place = (file: string | null, line: number | null) => (file ? `${file}${line ? `, line ${line}` : ''}` : null);
function source(p: AddressPart): string {
  const at = place(p.file, p.line);
  switch (p.kind) {
    case 'text': return at ? `written in ${at}` : 'written in your code';
    case 'variable': return `the variable ${p.name}${at ? `, read in ${at}` : ''}`;
    case 'setting': return `${p.name} in ${at}`;
    case 'config': return 'worked out by your Playwright config';
    case 'hidden': return `private${p.name ? `, from ${p.name}` : ''}${at ? ` in ${at}` : ''}`;
    case 'unknown': return `can’t be known without running the test${at ? `. See ${at}` : ''}`;
  }
}

/** An address, with the pieces that change from place to place picked out. */
export function AddressText({ address }: { address: Address }) {
  return <code className="address">{address.parts.map((p, i) => (p.kind === 'text' || p.kind === 'config' ? p.text : <span key={i} className={`from-${p.kind}`} title={source(p)}>{words(p)}</span>))}</code>;
}

function Steps({ address }: { address: Address }) {
  return <ol className="address-steps">{address.parts.map((p, i) => <li key={i}><code className={`from-${p.kind}`}>{words(p)}</code><span>{source(p)}</span></li>)}</ol>;
}

/** An address that opens to show how it's put together. */
export function AddressRow({ address: a, note }: { address: Address; note?: string }) {
  const at = place(a.file, a.line);
  const about = [note, a.sometimes && 'only in some cases'].filter(Boolean).join(', ');
  return <li><details><summary><span className="address-kind">{a.kind === 'base' ? 'Base' : a.kind === 'page' ? 'Opens' : a.method ?? 'Calls'}</span><AddressText address={a} />{about && <small>{about}</small>}</summary>
    <Steps address={a} />
    {at && <p className="faint">Used in {at}{a.via.length > 0 && `, through ${a.via.join(', then ')}`}.</p>}
  </details></li>;
}

const list = (hosts: string[]) => (hosts.length < 2 ? hosts.join() : `${hosts.slice(0, -1).join(', ')} and ${hosts.at(-1)}`);

/** Where a test should go in the chosen environment, and where it went. */
export function TestAddressList({ data, error }: { data: TestAddresses | null; error: string | null }) {
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="faint waiting" role="status"><Squares />Working out which addresses this test uses…</p>;
  if (data.problem) return null;
  const { base, opens, used, verdict, notes } = data;
  const all = [...(base ? [base] : []), ...opens], expected = [...new Set(all.map(a => a.host).filter(h => h !== null))];
  return <div className="test-addresses">
    {verdict === 'different' && <p className="note wrong-place"><b>This test may have gone to the wrong place.</b> On {data.environment} it should use {list(expected)}, but it used {list(used)}.</p>}
    {verdict === 'same' && <p className="faint">When it failed, it used the right addresses for {data.environment}.</p>}
    {all.length > 0 && <details className="address-list"><summary>{plural(all.length, 'address', 'addresses')} this test uses{data.environment && ` on ${data.environment}`}</summary>
      <ul>{all.map((a, i) => <AddressRow key={i} address={a} />)}</ul>
      <p className="faint">{data.asked ? 'Worked out from your Playwright config and your tests’ code, without running the test.' : 'Read from your tests’ code. Allow reruns on this environment to fill in what your Playwright config works out.'} <a href="#/environments">See every environment</a></p>
    </details>}
    {notes.map(n => <p key={n} className="faint">{n}</p>)}
  </div>;
}
