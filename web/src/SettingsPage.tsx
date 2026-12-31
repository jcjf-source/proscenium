import { useEffect, useState, type ReactNode } from 'react';
import type { SettingsView } from '../../shared/types.ts';
import { api, plural, useApi } from './api.ts';
import { Problem } from './bits.tsx';
import { TagPickers } from './TagPicker.tsx';

type Changes = Record<string, string | null>;
interface Form { view: SettingsView; changes: Changes; set: (name: string, value: string | null) => void; keep: (name: string) => void }
interface FieldProps { form: Form; name: string; label: string; help?: ReactNode; placeholder?: string; lines?: number; secret?: boolean }

const saved = (f: Form, name: string) => f.view.values[name];
/** Whether it's private: known to be, or found to be by the server. */
const isSecret = (f: Form, name: string, secret?: boolean) => secret || saved(f, name) === null;

function Field({ form, name, label, help, placeholder, lines, secret }: FieldProps) {
  const has = name in form.view.values, change = form.changes[name], outside = form.view.outside.includes(name);
  const [replacing, setReplacing] = useState(false);
  const id = `set-${name}`, hidden = isSecret(form, name, secret);
  const about = help && <small id={`${id}-help`}>{help}</small>;
  const type = (value: string) => { if (hidden && !value && !has) form.keep(name); else form.set(name, value); };
  let control: ReactNode;
  if (outside) control = <p className="fixed">Set on this computer, outside the file, so it can’t be changed here.</p>;
  else if (hidden && has && change === undefined && !replacing) control = <p className="fixed"><span>Saved</span><button type="button" className="link" onClick={() => setReplacing(true)}>Replace<span className="sr"> {label}</span></button><button type="button" className="link" onClick={() => form.set(name, '')}>Remove<span className="sr"> {label}</span></button></p>;
  else if (hidden && has && change === '' && !replacing) control = <p className="fixed"><span>Will be removed</span><button type="button" className="link" onClick={() => form.keep(name)}>Keep it</button></p>;
  else if (hidden) control = <div className="with-button"><input id={id} type="password" autoComplete="new-password" spellCheck={false} autoFocus={replacing} value={change ?? ''} onChange={e => type(e.target.value)} aria-describedby={about ? `${id}-help` : undefined} />{replacing && <button type="button" className="link" onClick={() => { setReplacing(false); form.keep(name); }}>Keep the saved one</button>}</div>;
  else {
    const props = { id, value: change ?? saved(form, name) ?? '', placeholder, spellCheck: false, 'aria-describedby': about ? `${id}-help` : undefined };
    control = lines ? <textarea {...props} rows={lines} onChange={e => type(e.target.value)} /> : <input {...props} autoComplete="off" onChange={e => type(e.target.value)} />;
  }
  return <div className="setting"><label htmlFor={id}>{label}</label>{control}{about}</div>;
}

/** Datadog's environment and services, chosen from a list once there are keys to ask with. */
function Tags({ form }: { form: Form }) {
  const { data } = useApi<{ ready: boolean }>('/api/cron');
  const names = ['DD_ENV', 'DD_SERVICES'], help = 'What new cron dashboards start with. You can choose others on each dashboard. Also used to check for traces.';
  if (!data?.ready || names.some(n => form.view.outside.includes(n) || form.view.values[n] === null)) return <><Field form={form} name="DD_ENV" label="Usual environment" /><Field form={form} name="DD_SERVICES" label="Usual services" help={`Separated by commas. ${help} Save your keys to choose from a list.`} /></>;
  const now = (n: string) => (form.changes[n] === undefined ? form.view.values[n] : form.changes[n]) ?? '';
  return <div className="setting"><b>Usual environment and services</b>
    <TagPickers start="No usual environment" value={{ env: now('DD_ENV').trim() || null, services: now('DD_SERVICES').split(/[\s,]+/).filter(Boolean) }} onChange={v => { const put = (n: string, to: string) => (to || n in form.view.values ? form.set(n, to) : form.keep(n)); put('DD_ENV', v.env ?? ''); put('DD_SERVICES', v.services.join(', ')); }} />
    <small>{help}</small></div>;
}

/** The numbers in use for blocks such as API_1_ and API_2_. */
function blocks(form: Form, kind: 'API' | 'RERUN'): number[] {
  const live = (n: string) => (form.changes[n] === undefined ? n in form.view.values : form.changes[n] !== null);
  const numbers = [...new Set([...Object.keys(form.view.values), ...Object.keys(form.changes)])].filter(live).map(n => Number(n.match(new RegExp(`^${kind}_(\\d+)_`))?.[1])).filter(Boolean);
  return [...new Set(numbers)].sort((a, b) => a - b);
}

function Blocks({ form, kind, add, children }: { form: Form; kind: 'API' | 'RERUN'; add: string; children: (n: number) => ReactNode }) {
  const [extra, setExtra] = useState<number[]>([]);
  const used = blocks(form, kind);
  const shown = [...new Set([...used, ...extra])].sort((a, b) => a - b);
  const remove = (n: number) => {
    const own = `${kind}_${n}_`;
    for (const name of Object.keys(form.changes)) if (name.startsWith(own)) form.keep(name);
    for (const name of Object.keys(form.view.values)) if (name.startsWith(own)) form.set(name, null);
    setExtra(x => x.filter(e => e !== n));
  };
  const free = Array.from({ length: 20 }, (_, i) => i + 1).find(n => !shown.includes(n) && !Object.keys(form.changes).some(c => c.startsWith(`${kind}_${n}_`)));
  return <>
    {shown.map(n => <div key={n} className="setting-block">{children(n)}<button type="button" className="link" onClick={() => remove(n)}>Remove this {kind === 'API' ? 'system' : 'environment'}</button></div>)}
    {free && <button type="button" className="button quiet" onClick={() => setExtra(x => [...x, free])}>{add}</button>}
  </>;
}

/** Variables with names of the user's choosing, all sharing a start such as RERUN_SET_. */
function Variables({ form, prefix, label, help }: { form: Form; prefix: string; label: string; help: ReactNode }) {
  const [name, setName] = useState('');
  const names = [...new Set([...Object.keys(form.view.values), ...Object.keys(form.changes)])].filter(n => n.startsWith(prefix) && form.changes[n] !== null).sort();
  const clean = name.trim(), fine = /^[A-Za-z_]\w{0,79}$/.test(clean) && !names.includes(prefix + clean);
  const add = () => { if (fine) { form.set(prefix + clean, ''); setName(''); } };
  return <div className="setting variables"><label htmlFor={`add-${prefix}`}>{label}</label><small>{help}</small>
    {names.map(n => <div key={n} className="variable"><Field form={form} name={n} label={n.slice(prefix.length)} secret={!(n in form.view.values) && /pass|pwd|secret|token|key|cred|auth|conn/i.test(n.slice(prefix.length))} /><button type="button" className="link" onClick={() => (n in form.view.values ? form.set(n, null) : form.keep(n))}>Remove<span className="sr"> {n.slice(prefix.length)}</span></button></div>)}
    <div className="with-button"><input id={`add-${prefix}`} value={name} placeholder="Name, such as REGION" autoComplete="off" spellCheck={false} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} /><button type="button" className="button quiet" disabled={!fine} onClick={add}>Add</button></div>
  </div>;
}

export function SettingsPage() {
  const { data, error, reload } = useApi<SettingsView>('/api/settings');
  const [after, setAfter] = useState<SettingsView | null>(null);
  const [changes, setChanges] = useState<Changes>({});
  // Starting each field afresh after a save closes any that were being replaced.
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const view = after ?? data;
  const count = Object.keys(changes).length;

  useEffect(() => {
    if (!count) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [count > 0]);
  // The bar appears with the first change, and mustn't cover what's being typed in.
  useEffect(() => { if (count) document.activeElement?.scrollIntoView({ block: 'nearest' }); }, [count > 0]);
  useEffect(() => {
    if (!view?.waiting) return;
    const timer = setInterval(() => void api<SettingsView>('/api/settings').then(setAfter, () => { /* asks again shortly */ }), 2000);
    return () => clearInterval(timer);
  }, [view?.waiting]);

  if (error && !view) return <main className="page"><Problem message={error} retry={reload} /></main>;
  if (!view) return <main className="page" aria-busy="true" />;

  const keep = (name: string) => setChanges(c => { const { [name]: _, ...rest } = c; return rest; });
  const set = (name: string, value: string | null) => { setDone(false); if (value !== null && view.values[name] === value) keep(name); else setChanges(c => ({ ...c, [name]: value })); };
  const form: Form = { view, changes, set, keep };
  const act = async (work: () => Promise<SettingsView>) => {
    setBusy(true); setProblem(null); setDone(false);
    try { setAfter(await work()); setChanges({}); setRound(r => r + 1); setDone(true); } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  const save = () => act(async () => {
    const send = (trust: string[]) => api<SettingsView>('/api/settings', { method: 'PUT', body: JSON.stringify({ version: view.version, changes, trust }) });
    try { return await send([]); } catch (e) {
      const { hosts } = e as { hosts?: string[] };
      if (!hosts) throw e;
      if (!confirm(`Proscenium would send your sign-in to ${hosts.join(' and ')}. Only agree if you know and trust that address.`)) throw new Error('Nothing was saved.');
      return await send(hosts);
    }
  });

  return (
    <main className="page settings">
      <nav className="crumbs" aria-label="Breadcrumb"><a href="#/connections">Connections</a></nav>
      <header className="page-head"><h1>Settings</h1><p>Kept in <code>{view.path}</code> on this PC. Saved logins are never shown here, only replaced or removed.</p></header>
      {view.changed && <div className="note split"><span>The file has changed since Proscenium last read it.</span><button className="button quiet" disabled={busy} onClick={() => void act(() => api<SettingsView>('/api/settings/use', { method: 'POST' }))}>Use the changes</button></div>}
      {view.waiting && <p className="note" role="status">Saved. These settings will be used as soon as {view.waiting} has finished.</p>}
      {view.restart && <p className="note" role="status">The port or data folder has changed. Close Proscenium and start it again to use it.</p>}
      <form key={round} onSubmit={e => { e.preventDefault(); if (count && !busy) void save(); }}>
        <section><h2>Azure DevOps</h2>
          <Field form={form} name="ADO_LINKS" label="Links to pipelines or projects" lines={3} placeholder="https://dev.azure.com/org/project" help={<>One per line. Most are easier to add and name on the <a href="#/pipelines">Pipelines</a> page. Links to your own Azure DevOps Server have to go here.</>} />
          <Field form={form} name="ADO_PAT" label="Access token" secret help="Leave empty to sign in with “az login”. A token needs Build (read), Test Management (read) for pass percentages, and Code (read) for repos and pull requests." />
        </section>
        <section><h2>Your tests</h2>
          <Field form={form} name="TEST_REPO" label="Test repository" placeholder="https://dev.azure.com/org/project/_git/ui-tests" help="A link, or a folder on this PC. Shows each test’s code and what changed in it." />
          <Field form={form} name="RERUN_FOLDER" label="Folder to rerun tests from" placeholder="C:\repos\ui-tests" help="Your copy of the tests, after “npm install”. Not needed if the test repository is a folder." />
          <Variables form={form} prefix="RERUN_SET_" label="Extra variables for reruns" help="Only needed when a failing test’s page says that one is missing." />
          <details open={blocks(form, 'RERUN').length > 0}><summary>List environments by hand</summary><p className="faint">Proscenium normally works these out from your pipeline. Leave production out, as reruns are allowed on anything listed here.</p>
            <Blocks form={form} kind="RERUN" add="Add an environment">{n => <>
              <Field form={form} name={`RERUN_${n}_NAME`} label="Name" placeholder="Test" />
              <Field form={form} name={`RERUN_${n}_URL`} label="Address" placeholder="https://test.example.com" help="Used to recognise where a test failed." />
              <Variables form={form} prefix={`RERUN_${n}_SET_`} label="Variables your Playwright config reads" help="Such as BASE_URL." />
            </>}</Blocks></details>
        </section>
        <section><h2>Systems you test</h2><p className="faint">How to sign in to other systems, so the <a href="#/docs">API docs</a> page can check the connection.</p>
          <Blocks form={form} kind="API" add="Add a system">{n => <>
            <Field form={form} name={`API_${n}_NAME`} label="Name" />
            <Field form={form} name={`API_${n}_URL`} label="Address" placeholder="https://api.test.example.com/v1/accounts" help="The login is only ever sent here. One that needs signing in is best." />
            <Field form={form} name={`API_${n}_CERT`} label="Certificate file" placeholder="C:\certs\partner.pfx" help=".pfx, .p12 or .pem" />
            <Field form={form} name={`API_${n}_KEY`} label="Private key file" help="Only for a .pem certificate with its key in a second file." />
            <Field form={form} name={`API_${n}_CERT_PASSWORD`} label="Certificate password" secret />
            <Field form={form} name={`API_${n}_USERNAME`} label="Username" secret />
            <Field form={form} name={`API_${n}_PASSWORD`} label="Password" secret />
          </>}</Blocks>
        </section>
        <section><h2>Datadog</h2>
          <Field form={form} name="DD_SITE" label="Site" placeholder="datadoghq.eu" />
          <Field form={form} name="DD_API_KEY" label="API key" secret />
          <Field form={form} name="DD_APP_KEY" label="Application key" secret help="Needs timeseries_query, plus monitors_read, logs_read_data and apm_read if you use monitors, logs or traces." />
          <Tags key={view.version} form={form} />
        </section>
        <section><h2>Proscenium</h2>
          <div className="setting"><label className="tick-line"><input type="checkbox" disabled={view.outside.includes('PROSCENIUM_UPDATES')} checked={(changes.PROSCENIUM_UPDATES ?? view.values.PROSCENIUM_UPDATES ?? 'on').trim().toLowerCase() !== 'off'} onChange={e => set('PROSCENIUM_UPDATES', e.target.checked ? 'on' : 'off')} />Look for new versions</label></div>
          <Field form={form} name="PROSCENIUM_RULES" label="Your own rules file" placeholder="./my-rules.json" help="Can be in a shared folder, so a team uses the same one." />
          <Field form={form} name="PROSCENIUM_MAX_UPLOAD_MB" label="Largest file to import, in MB" placeholder="2048" />
          <details><summary>Port and data folder</summary><p className="faint">These need Proscenium to be restarted. Changing the data folder doesn’t move what’s in the old one.</p>
            <Field form={form} name="PORT" label="Port" placeholder="4600" /><Field form={form} name="PROSCENIUM_DATA_DIR" label="Data folder" placeholder="./data" /></details>
          {view.others.length > 0 && <p className="faint">The file also sets {view.others.join(', ')}. Those are left as they are.</p>}
        </section>
        {(count > 0 || problem || done) && <div className="save-bar">
          <div role="status">{problem ? <span className="error">{problem}</span> : done && !count ? <>{view.waiting || view.restart ? 'Saved.' : 'Saved, and in use now.'} <a href="#/connections">Check the connections</a></> : `${plural(count, 'change')} not saved yet`}</div>
          {count > 0 && <><button type="button" className="button quiet" disabled={busy} onClick={() => { setChanges({}); setProblem(null); setRound(r => r + 1); }}>Discard</button><button className="button" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></>}
        </div>}
      </form>
    </main>
  );
}
