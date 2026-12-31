import { useEffect, useRef, useState, type DragEvent } from 'react';
import type { CronDashboard, PipelineStatus, RunSummary, Tile, TileType } from '../../shared/types.ts';
import { AddPipelines } from './AddPipelines.tsx';
import { ago, api, plural, useApi } from './api.ts';
import { Problem } from './bits.tsx';
import type { Downloads } from './Downloads.tsx';
import { ImportLatest } from './PipelineRows.tsx';
import { standing, type Pipelines } from './pipelines.ts';
import { seriesFor } from './rates.tsx';
import { byPipeline, isPlain, kinds, TileBody } from './tiles.tsx';

const widths: [Tile['width'], string][] = [[2, 'Small'], [3, 'Half'], [4, 'Large'], [6, 'Full']];
const pages: Partial<Record<TileType, string>> = { pipelines: '#/pipelines', runs: '#/runs', trend: '#/runs', cron: '#/cron', coming: '#/rules' };
const nameOf = (t: Tile) => t.title ?? kinds[t.type].name;

function Options({ tile, pipelines, onSave, onClose }: { tile: Tile; pipelines: PipelineStatus[]; onSave: (t: Tile) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(tile);
  const { data: cron } = useApi<{ dashboards: CronDashboard[] }>('/api/cron');
  useEffect(() => { dialog.current?.showModal(); }, []);
  const [some, setSome] = useState(tile.pipelines.length > 0);
  const flip = (id: string) => setDraft(d => ({ ...d, pipelines: d.pipelines.includes(id) ? d.pipelines.filter(p => p !== id) : [...d.pipelines, id] }));
  return <dialog ref={dialog} className="import" aria-labelledby="options-title" onClose={onClose}>
    <form onSubmit={e => { e.preventDefault(); onSave({ ...draft, title: draft.title?.trim() || null, pipelines: some ? draft.pipelines : [] }); dialog.current?.close(); }}>
      <h2 id="options-title">{kinds[tile.type].name}</h2>
      <label className="field">Title<input autoFocus value={draft.title ?? ''} maxLength={60} placeholder={kinds[tile.type].name} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
      {tile.type === 'flaky' && <label className="field">Look back over<select value={draft.days} onChange={e => setDraft({ ...draft, days: Number(e.target.value) as Tile['days'] })}>{[7, 14, 30, 90].map(d => <option key={d} value={d}>{d} days</option>)}</select></label>}
      {tile.type === 'rates' && <>
        <label className="field">Show<select value={draft.below ? 'below' : 'all'} onChange={e => setDraft({ ...draft, below: e.target.value === 'below' })}><option value="all">Every pipeline</option><option value="below">Only ones below the pass mark</option></select></label>
        <label className="field">Order<select value={draft.order} onChange={e => setDraft({ ...draft, order: e.target.value as Tile['order'] })}><option value="lowest">Lowest pass rate first</option><option value="newest">Newest build first</option><option value="name">By name</option></select></label>
        <label className="field">Builds to go back<select value={draft.builds} onChange={e => setDraft({ ...draft, builds: Number(e.target.value) as Tile['builds'] })}>{[10, 20, 30].map(n => <option key={n} value={n}>{n}</option>)}</select></label>
      </>}
      {(tile.type === 'cron' || tile.type === 'services') && <label className="field">Go back<select value={draft.range} onChange={e => setDraft({ ...draft, range: e.target.value as Tile['range'] })}><option value="24h">24 hours</option><option value="7d">7 days</option></select></label>}
      {tile.type === 'cron' && isPlain(tile) && <label className="tick-line"><input type="checkbox" checked={draft.problems} onChange={e => setDraft({ ...draft, problems: e.target.checked })} />Only show jobs with problems</label>}
      {(tile.type === 'cron' || tile.type === 'health') && !!cron?.dashboards.length && <label className="field">Cron dashboard<select value={draft.cron ?? cron.dashboards[0].id} onChange={e => setDraft({ ...draft, cron: e.target.value })}>{cron.dashboards.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>}
      {byPipeline.has(tile.type) && pipelines.length > 0 && <>
        <fieldset><legend>Pipelines</legend><label><input type="radio" checked={!some} onChange={() => setSome(false)} />All of them</label><label><input type="radio" checked={some} onChange={() => setSome(true)} />Only some</label></fieldset>
        {some && <ul className="ticks">{pipelines.map(p => <li key={p.id}><label><input type="checkbox" checked={draft.pipelines.includes(p.id)} onChange={() => flip(p.id)} />{p.name}</label></li>)}</ul>}
      </>}
      <footer><button type="button" className="button quiet" onClick={() => dialog.current?.close()}>Cancel</button><button className="button" disabled={some && !draft.pipelines.length}>Done</button></footer>
    </form>
  </dialog>;
}

export function DashboardPage({ pipelines, downloads, arrived }: { pipelines: Pipelines; downloads: Downloads; arrived: string }) {
  const { data: layout, error, reload } = useApi<{ tiles: Tile[]; saved: boolean; older: boolean }>('/api/dashboard');
  const { data: runs } = useApi<RunSummary[]>(`/api/runs?${arrived}`);
  const [draft, setDraft] = useState<Tile[] | null>(null);
  const [options, setOptions] = useState<string | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const [keep, setKeep] = useState(() => localStorage.getItem('keep-dashboard') === 'yes');
  const list = pipelines.data?.pipelines;
  if (error || (pipelines.error && !list)) return <main className="page"><Problem message={(error ?? pipelines.error)!} retry={() => { reload(); pipelines.reload(); }} /></main>;
  if (!layout || !list || !runs) return <main className="page" aria-busy="true" />;

  if (!list.length && !runs.length) return <main className="page narrow">
    <header className="page-head"><h1>Add your pipelines</h1><p>Your dashboard starts here. Paste links from Azure DevOps, and Proscenium shows how each pipeline is doing and what’s failing.</p></header>
    <AddPipelines onAdded={pipelines.reload} />
    <p className="faint after">No pipeline to hand? You can import a report file or load samples on the <a href="#/runs">Runs</a> page.</p>
  </main>;

  const tiles = draft ?? layout.tiles;
  const editing = draft !== null;
  const unsure = list.filter(p => standing(p).unsure).length;
  const unread = list.filter(p => p.error || p.problem).length;
  const title = editing ? 'Customise your dashboard' : new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  const stamp = `${arrived} ${list.map(p => p.lastRun?.id).join()}`;
  const { checking, checkedAt, newCount, passMark } = pipelines.data!;
  const every = new Map([10, 20, 30].map(n => [n, seriesFor(list, runs, passMark, n)]));

  const change = (id: string, next: Partial<Tile>) => setDraft(d => d!.map(t => (t.id === id ? { ...t, ...next } : t)));
  const move = (id: string, by: number) => {
    const from = tiles.findIndex(t => t.id === id), to = from + by;
    if (to < 0 || to >= tiles.length) return;
    const next = [...tiles];
    next.splice(to, 0, ...next.splice(from, 1));
    setDraft(next);
    setSaid(`${nameOf(tiles[from])} moved to position ${to + 1} of ${tiles.length}`);
  };
  const over = (e: DragEvent, id: string) => {
    if (!dragged) return;
    e.preventDefault();
    if (dragged === id) return;
    // Only swap once past the middle, or tiles of different sizes flicker back and forth.
    const box = e.currentTarget.getBoundingClientRect();
    const from = tiles.findIndex(t => t.id === dragged), to = tiles.findIndex(t => t.id === id);
    const past = (e.clientX - box.left) / box.width + (e.clientY - box.top) / box.height;
    if (from < to ? past > 0.8 : past < 1.2) move(dragged, to - from);
  };
  const add = (type: TileType) => setDraft(d => [...d!, { id: Math.random().toString(36).slice(2, 10), type, width: kinds[type].width, title: null, pipelines: [], days: 14, cron: null, below: false, order: 'lowest', builds: 10, range: '24h', problems: false }]);
  const act = async (init: RequestInit) => { setProblem(null); try { await api('/api/dashboard', init); setDraft(null); reload(); } catch (e) { setProblem((e as Error).message); } };
  const chosen = tiles.find(t => t.id === options);

  return (
    <main className={`page dashboard ${editing ? 'editing' : ''}`}>
      <header className="page-head split">
        <div><h1>{title}</h1><p>{editing ? 'Drag tiles to move them, or use the arrows. Nothing changes until you save.' : list.length > 0 && <>{checking ? 'Checking Azure DevOps…' : checkedAt ? `Checked ${ago(checkedAt)}.` : ''} {newCount > 0 && <a href="#/pipelines">{plural(newCount, 'new build')} with test reports</a>}{unsure > 0 && ` ${plural(unsure, 'failed build')} ${unsure === 1 ? 'needs' : 'need'} importing to see how many tests passed.`}{unread > 0 && ` ${plural(unread, 'pipeline')} couldn’t be checked.`}</>}</p></div>
        <div>{editing ? <>{layout.saved && <button className="link" onClick={() => { if (confirm('Go back to the dashboard Proscenium started with? Your tiles will be lost.')) void act({ method: 'DELETE' }); }}>Start again</button>}<button className="button quiet" onClick={() => { setDraft(null); setProblem(null); }}>Cancel</button><button className="button" onClick={() => void act({ method: 'PUT', body: JSON.stringify({ tiles }) })}>Save</button></>
          : <><ImportLatest pipelines={list} downloads={downloads} /><button className="button quiet" onClick={() => setDraft(layout.tiles)}>Customise</button></>}</div>
      </header>
      {problem && <p className="error" role="alert">{problem}</p>}
      {layout.older && !keep && !editing && <div className="note split"><span>There’s a new dashboard, with pass rates and cron jobs first. Switching replaces your own arrangement.</span><span className="row"><button className="button" onClick={() => void act({ method: 'DELETE' })}>Use the new one</button><button className="button quiet" onClick={() => { localStorage.setItem('keep-dashboard', 'yes'); setKeep(true); }}>Keep mine</button></span></div>}
      <div className="sr" role="status">{said}</div>
      <div className="tiles">{tiles.map((t, i) => (
        <section key={t.id} className={`tile ${isPlain(t) ? 'plain' : ''} ${t.type} w${t.width} ${dragged === t.id ? 'dragged' : ''}`} aria-label={nameOf(t)} onDragOver={e => over(e, t.id)} onDrop={e => { if (dragged) e.preventDefault(); }}>
          {(editing || !isPlain(t)) && <header draggable={editing} onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', nameOf(t)); setDragged(t.id); }} onDragEnd={() => setDragged(null)}>
            <h2>{!editing && pages[t.type] ? <a href={pages[t.type]}>{nameOf(t)}</a> : nameOf(t)}</h2>
          </header>}
          {editing && <div className="tile-tools">
            <div className="switch" role="group" aria-label="Size">{widths.map(([w, label]) => <button key={w} aria-pressed={t.width === w} onClick={() => change(t.id, { width: w })}>{label}</button>)}</div>
            <button className="icon" aria-label={`Move ${nameOf(t)} earlier`} title="Move earlier" disabled={i === 0} onClick={() => move(t.id, -1)}>←</button><button className="icon" aria-label={`Move ${nameOf(t)} later`} title="Move later" disabled={i === tiles.length - 1} onClick={() => move(t.id, 1)}>→</button>
            <button className="link" onClick={() => setOptions(t.id)}>Options</button><button className="link" onClick={() => setDraft(tiles.filter(x => x.id !== t.id))}>Remove</button>
          </div>}
          <div className="tile-body" inert={editing}><TileBody tile={t} pipelines={list} downloads={downloads} stamp={stamp} series={every.get(t.type === 'rates' ? t.builds : 30)!} title={nameOf(t)} editing={editing} /></div>
        </section>))}
      </div>
      {!tiles.length && <p className="faint">There’s nothing on this dashboard. {editing ? 'Add a tile below.' : <button className="link" onClick={() => setDraft([])}>Add some tiles</button>}</p>}
      {editing && <fieldset className="adders tile-adders"><legend>Add a tile</legend>{(Object.keys(kinds) as TileType[]).map(k => <button key={k} type="button" onClick={() => add(k)}><b>{kinds[k].name}</b><small>{kinds[k].about}</small></button>)}</fieldset>}
      {chosen && <Options key={chosen.id} tile={chosen} pipelines={list} onSave={t => change(t.id, t)} onClose={() => setOptions(null)} />}
    </main>
  );
}
