import { useEffect, useRef, useState } from 'react';
import type { CronDashboard, CronJob, CronSource, CronView, TagChoice } from '../../shared/types.ts';
import { ago, api, plural } from './api.ts';
import { TagPickers } from './TagPicker.tsx';

const blank = { kubernetes: { type: 'kubernetes', filter: '' }, monitors: { type: 'monitors', query: '' }, logs: { type: 'logs', name: '', success: '', failure: '', everyMinutes: null } } satisfies Record<CronSource['type'], CronSource>;
type Of<T extends CronSource['type']> = Extract<CronSource, { type: T }>;
type Looked = { jobs: CronJob[]; problem: string | null } | 'looking' | null;

/** Asks Datadog what a source would show, once typing has paused. */
function usePreview(source: CronSource | null, { env, services }: TagChoice): Looked {
  const key = source && JSON.stringify({ ...source, env, services });
  const [found, setFound] = useState<{ key: string; result: Looked } | null>(null);
  useEffect(() => {
    if (!key) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      api<CronView>('/api/cron/preview', { method: 'POST', body: key, signal: abort.signal }).then(
        v => ({ jobs: v.jobs, problem: v.problems[0] ?? null }), (e: Error) => ({ jobs: [], problem: e.message }),
      ).then(result => { if (!abort.signal.aborted) setFound({ key, result }); });
    }, 700);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [key]);
  return !key ? null : found?.key === key ? found.result : 'looking';
}

function Matches({ looked, noun }: { looked: Looked; noun: string }) {
  if (!looked) return null;
  if (looked === 'looking') return <p className="matches" role="status">Checking with Datadog…</p>;
  if (looked.problem) return <p className="matches" role="status">{looked.problem}</p>;
  return <p className="matches" role="status"><b>Shows {plural(looked.jobs.length, noun)}:</b> {looked.jobs.slice(0, 6).map(j => j.name).join(', ')}{looked.jobs.length > 6 && ` and ${looked.jobs.length - 6} more`}</p>;
}

/** The namespaces a filter picks, or null if it's something only the text box can show. */
function namespacesIn(filter: string): string[] | null {
  if (!filter.trim()) return [];
  const one = filter.trim().match(/^kube_namespace:([a-z0-9-]+)$/);
  const many = filter.trim().match(/^kube_namespace IN \(([a-z0-9-, ]+)\)$/);
  return one ? [one[1]] : many ? many[1].split(',').map(s => s.trim()) : null;
}

function Kubernetes({ source, tags, onChange }: { tags: TagChoice; source: Of<'kubernetes'>; onChange: (s: CronSource) => void }) {
  const everything = usePreview(blank.kubernetes, tags);
  const matching = usePreview(source, tags);
  const [custom, setCustom] = useState(namespacesIn(source.filter) === null);
  const picked = namespacesIn(source.filter) ?? [];
  const counts = new Map<string, number>();
  if (everything && everything !== 'looking') for (const j of everything.jobs) counts.set(j.group, (counts.get(j.group) ?? 0) + 1);
  for (const n of picked) if (!counts.has(n)) counts.set(n, 0);
  const pick = (list: string[]) => onChange({ ...source, filter: !list.length ? '' : list.length === 1 ? `kube_namespace:${list[0]}` : `kube_namespace IN (${list.join(',')})` });
  return <>
    {custom
      ? <label className="field">Datadog tags<input value={source.filter} onChange={e => onChange({ ...source, filter: e.target.value })} placeholder="env:prod team:payments" /></label>
      : counts.size > 0 && <div className="chips" role="group" aria-label="Namespaces to show">
        <button type="button" aria-pressed={!picked.length} onClick={() => pick([])}>Everything</button>
        {[...counts].sort(([a], [b]) => a.localeCompare(b)).map(([n, count]) => <button key={n} type="button" aria-pressed={picked.includes(n)} onClick={() => pick(picked.includes(n) ? picked.filter(x => x !== n) : [...picked, n])}>{n || 'No namespace'}{count > 0 && <small>{count}</small>}</button>)}
      </div>}
    <Matches looked={matching} noun="job" />
    <button type="button" className="link" onClick={() => { if (custom && namespacesIn(source.filter) === null) pick([]); setCustom(!custom); }}>{custom ? 'Choose from a list instead' : 'Choose by Datadog tag instead'}</button>
  </>;
}

function Monitors({ source, tags, onChange }: { tags: TagChoice; source: Of<'monitors'>; onChange: (s: CronSource) => void }) {
  const looked = usePreview(source.query.trim() ? source : null, tags);
  return <>
    <label className="field">Find monitors by name or tag<input value={source.query} onChange={e => onChange({ ...source, query: e.target.value })} placeholder="backup" /></label>
    <Matches looked={looked} noun="monitor" />
  </>;
}

const often: [string, number | null][] = [['Not sure', null], ['Every 5 minutes', 5], ['Every 15 minutes', 15], ['Every 30 minutes', 30], ['Every hour', 60], ['Every 6 hours', 360], ['Every 12 hours', 720], ['Every day', 1440], ['Every week', 10080]];

function Logs({ source, tags, onChange }: { tags: TagChoice; source: Of<'logs'>; onChange: (s: CronSource) => void }) {
  // The name doesn't change what's found, so don't ask again for it.
  const looked = usePreview(source.success.trim() ? { ...source, name: 'Preview' } : null, tags);
  const job = looked && looked !== 'looking' ? looked.jobs[0] : null;
  const listed = often.some(([, m]) => m === source.everyMinutes);
  return <>
    <div className="pair">
      <label className="field">What’s the job called?<input value={source.name} onChange={e => onChange({ ...source, name: e.target.value })} placeholder="Nightly export" /></label>
      <label className="field">How often should it run?<select value={source.everyMinutes ?? ''} onChange={e => onChange({ ...source, everyMinutes: e.target.value ? Number(e.target.value) : null })}>
        {often.map(([label, m]) => <option key={label} value={m ?? ''}>{label}</option>)}{!listed && <option value={source.everyMinutes!}>Every {source.everyMinutes} minutes</option>}
      </select></label>
    </div>
    <label className="field">What does it log when it works?<input value={source.success} onChange={e => onChange({ ...source, success: e.target.value })} placeholder='"export finished"' /></label>
    <label className="field">What does it log when it fails? <span>(optional)</span><input value={source.failure} onChange={e => onChange({ ...source, failure: e.target.value })} placeholder='"export failed"' /></label>
    {job ? <p className="matches" role="status"><b>{job.lastRun ? 'Found in the last 24 hours.' : 'Nothing logged in the last 24 hours.'}</b> {job.lastSuccess ? `Last worked ${ago(job.lastSuccess)}.` : job.lastRun ? 'No successful runs.' : 'Check the wording matches your logs exactly.'}</p> : <Matches looked={looked} noun="job" />}
  </>;
}

const kinds = {
  kubernetes: ['Kubernetes cron jobs', 'Every job in your cluster, or just some namespaces'],
  monitors: ['Datadog monitors', 'Alerts you’ve already set up'],
  logs: ['A job found in logs', 'Anything else that writes a line when it runs'],
} as const;

export function CronEditor({ dashboard, usual, ready, onClose, onSaved, onDeleted }: { dashboard: CronDashboard | null; /** What a new dashboard starts with. */ usual: TagChoice; ready: boolean; onClose: () => void; onSaved: (d: CronDashboard) => void; onDeleted: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const nextKey = useRef(0);
  const [name, setName] = useState(dashboard?.name ?? '');
  const [sources, setSources] = useState(() => (dashboard?.sources ?? [blank.kubernetes]).map(source => ({ key: nextKey.current++, source })));
  const [tags, setTags] = useState<TagChoice>(() => { const { env, services } = dashboard ?? usual; return { env, services }; });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const act = async (work: () => Promise<void>) => { setBusy(true); setError(null); try { await work(); } catch (e) { setError((e as Error).message); setBusy(false); } };
  const save = () => act(async () => onSaved(await api<CronDashboard>(dashboard ? `/api/cron/${dashboard.id}` : '/api/cron', { method: dashboard ? 'PUT' : 'POST', body: JSON.stringify({ name, sources: sources.map(s => s.source), ...tags }) })));
  const remove = () => { if (confirm(`Delete the dashboard "${dashboard!.name}"? Nothing in Datadog changes.`)) void act(async () => { await api(`/api/cron/${dashboard!.id}`, { method: 'DELETE' }); onDeleted(); }); };

  return (
    <dialog ref={dialog} className="import wide" aria-labelledby="cron-title" onClose={onClose}>
      <form onSubmit={e => { e.preventDefault(); if (!busy) void save(); }}>
        <h2 id="cron-title">{dashboard ? 'Edit dashboard' : 'New dashboard'}</h2>
        <label className="field">Name<input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Billing jobs" /></label>
        {ready && <div className="only"><b>Only show jobs tagged with</b><TagPickers value={tags} onChange={setTags} /></div>}
        {sources.map(({ key, source: s }) => {
          const change = (next: CronSource) => setSources(all => all.map(x => (x.key === key ? { key, source: next } : x)));
          return <div key={key} className="cron-source">
            <header><h3>{kinds[s.type][0]}</h3><button type="button" className="link" onClick={() => setSources(all => all.filter(x => x.key !== key))}>Remove</button></header>
            {s.type === 'kubernetes' ? <Kubernetes tags={tags} source={s} onChange={change} /> : s.type === 'monitors' ? <Monitors tags={tags} source={s} onChange={change} /> : <Logs tags={tags} source={s} onChange={change} />}
          </div>;
        })}
        <fieldset className="adders"><legend>{sources.length ? 'Add something else' : 'What do you want to see?'}</legend>{(['kubernetes', 'monitors', 'logs'] as const).map(t => <button key={t} type="button" onClick={() => setSources(all => [...all, { key: nextKey.current++, source: blank[t] }])}><b>{kinds[t][0]}</b><small>{kinds[t][1]}</small></button>)}</fieldset>
        {error && <p className="error" role="alert">{error}</p>}
        <footer>{dashboard && <button type="button" className="link" style={{ marginRight: 'auto' }} onClick={remove}>Delete dashboard</button>}<button type="button" className="button quiet" onClick={() => dialog.current?.close()}>Cancel</button><button className="button" disabled={busy}>Save</button></footer>
      </form>
    </dialog>
  );
}
