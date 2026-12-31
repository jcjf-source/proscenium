import { useEffect, useRef, useState } from 'react';
import type { PipelineFound } from '../../shared/types.ts';
import { ago, api, plural } from './api.ts';
import { readLines } from './links.ts';

interface Choice { url: string; name: string; on: boolean; folder: string | null; lastRun: number | null; known: boolean }
interface Group { key: string; title: string | null; whole: Choice | null; error: string | null; choices: Choice[] }

/** Turns pasted links into named pipelines. A project link offers the pipelines inside it. */
export function AddPipelines({ onAdded, onCancel }: { onAdded: () => void; onCancel?: () => void }) {
  const [text, setText] = useState('');
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const look = async () => {
    const { links: lines, unread } = readLines(text);
    if (!lines.length) { setProblem('There’s no link in that. Copy one from the address bar in Azure DevOps.'); return; }
    setBusy(true); setProblem(null);
    try {
      const found = await api<PipelineFound[]>('/api/pipelines/look', { method: 'POST', body: JSON.stringify({ links: lines.map(l => l.url) }) });
      const singles: Choice[] = [];
      const rest: Group[] = [];
      const failed: Group[] = unread.map((line, i) => ({ key: `u${i}`, title: line, whole: null, error: 'There’s no link on this line.', choices: [] }));
      found.forEach((f, i) => {
        const own: Choice = { url: f.url, name: lines[i]?.name || f.name, on: !f.known, folder: null, lastRun: null, known: f.known };
        if (f.error) failed.push({ key: `${i}`, title: f.url, whole: null, error: f.error, choices: [] });
        else if (f.pipelines) rest.push({ key: `${i}`, title: f.name, whole: { ...own, name: lines[i]?.name || `${f.name}: everything`, on: false }, error: null, choices: f.pipelines.map(p => ({ ...p, on: false })) });
        else if (!singles.some(s => s.url === own.url)) singles.push(own);
      });
      // A pipeline pasted on its own can be in a pasted project too. Both rows then change together.
      for (const g of rest) g.choices = g.choices.map(c => ({ ...c, ...(({ name, on }) => ({ name, on }))(singles.find(s => s.url === c.url) ?? c) }));
      setGroups([...failed, ...(singles.length ? [{ key: 'singles', title: null, whole: null, error: null, choices: singles }] : []), ...rest]);
    } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  const all = groups?.flatMap(g => [...(g.whole ? [g.whole] : []), ...g.choices]) ?? [];
  const picked = [...new Map(all.filter(c => c.on && !c.known).map(c => [c.url, c])).values()];
  const change = (url: string, next: Partial<Choice>) => setGroups(gs => gs!.map(g => ({ ...g, whole: g.whole?.url === url ? { ...g.whole, ...next } : g.whole, choices: g.choices.map(c => (c.url === url ? { ...c, ...next } : c)) })));
  const add = async () => {
    setBusy(true); setProblem(null);
    try { await api('/api/pipelines', { method: 'POST', body: JSON.stringify({ items: picked.map(({ url, name }) => ({ url, name })) }) }); onAdded(); } catch (e) { setProblem((e as Error).message); setBusy(false); }
  };
  const row = (c: Choice, original?: string, label?: string) => <li key={c.url} className={c.on ? 'on' : undefined}>
    <input type="checkbox" checked={c.on || c.known} disabled={c.known} onChange={e => change(c.url, { on: e.target.checked })} aria-label={`Add ${original ?? c.name}`} />
    {c.on && !c.known ? <input className="name" value={c.name} onChange={e => change(c.url, { name: e.target.value })} aria-label={`Name for ${original ?? c.name}`} maxLength={80} /> : <button type="button" disabled={c.known} onClick={() => change(c.url, { on: true })}>{label ?? c.name}</button>}
    <small>{c.known ? 'Already added' : [c.folder, c.lastRun && `ran ${ago(c.lastRun)}`].filter(Boolean).join(' · ')}</small>
  </li>;
  const q = filter.trim().toLowerCase();

  if (!groups) return <form className="add-pipelines" onSubmit={e => { e.preventDefault(); if (text.trim() && !busy) void look(); }}>
    <label className="field" htmlFor="links">Links from Azure DevOps</label>
    <textarea id="links" rows={5} autoFocus value={text} onChange={e => setText(e.target.value)} placeholder={'https://dev.azure.com/org/project/_build?definitionId=12\nhttps://dev.azure.com/org/project'} />
    <p className="faint">One per line. Link to a project or repo and you can pick from its pipelines. You can put a name before a link.</p>
    {problem && <p className="error" role="alert">{problem}</p>}
    <footer>{onCancel && <button type="button" className="button quiet" onClick={onCancel}>Cancel</button>}<button className="button" disabled={busy || !text.trim()}>{busy ? 'Looking…' : 'Find pipelines'}</button></footer>
  </form>;

  return <form className="add-pipelines" onSubmit={e => { e.preventDefault(); if (picked.length && !busy) void add(); }}>
    <p>Tick the ones you want, and change any name to what your team calls it.</p>
    <div className="found">{groups.map(g => {
      const shown = q ? g.choices.filter(c => c.on || `${c.name} ${c.folder ?? ''}`.toLowerCase().includes(q)) : g.choices;
      return <section key={g.key}>
        {g.title && <header><h3>{g.title}</h3>{g.choices.length > 0 && <small>{plural(g.choices.length, 'pipeline')}</small>}</header>}
        {g.error && <p className="error">{g.error}</p>}
        {g.choices.length > 8 && <input type="search" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Find a pipeline" aria-label="Find a pipeline" />}
        <ul>{shown.map(c => row(c))}{g.whole && !q && row(g.whole, `everything in ${g.title}`, `Everything in ${g.title} as one entry, including pipelines added later`)}</ul>
        {q && !shown.length && <p className="faint">No pipelines match “{filter.trim()}”.</p>}
      </section>;
    })}</div>
    {problem && <p className="error" role="alert">{problem}</p>}
    <footer><button type="button" className="button quiet" disabled={busy} onClick={() => setGroups(null)}>Back</button><button className="button" disabled={busy || !picked.length}>{picked.length ? `Add ${plural(picked.length, 'pipeline')}` : 'Add'}</button></footer>
  </form>;
}

export function AddPipelinesDialog({ onAdded, onClose }: { onAdded: () => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="import wide" aria-labelledby="add-title" onClose={onClose}><div className="dialog-body"><h2 id="add-title">Add pipelines</h2><AddPipelines onAdded={() => { onAdded(); dialog.current?.close(); }} onCancel={() => dialog.current?.close()} /></div></dialog>;
}
