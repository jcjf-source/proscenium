import { useEffect, useRef, useState } from 'react';
import type { CronDashboard, FoundTest, PipelineStatus, RunSummary } from '../../shared/types.ts';
import { outcomeLabel, plural, useApi } from './api.ts';
import { Logo, Mark } from './bits.tsx';
import { UpdateButton, VersionLine, type Updates } from './Updates.tsx';
import { currentTheme, setTheme, themes, type Theme } from './theme.ts';

const icons = {
  dashboard: 'M3 3h6v8H3zM11 3h6v5h-6zM11 10h6v7h-6zM3 13h6v4H3z', pipelines: 'M3 5h14M3 10h9M3 15h5', runs: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM8.300 7.300l4.200 2.700-4.200 2.700z', suite: 'M4 10.500l3.500 3.500L16 5.500',
  cron: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM10 6v4.300l2.800 1.700', services: 'M3 4h14v5H3zM3 11h14v5H3zM6 6.500h.01M6 13.500h.01', docs: 'M5 2.500h7l3 3v12H5zM8 9h4M8 12.500h4', rules: 'M10 5c-2-1.500-4-1.500-7-1.500v12c3 0 5 0 7 1.500 2-1.500 4-1.500 7-1.500v-12c-3 0-5 0-7 1.500zM10 5v12',
  environments: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM3 10h14M10 3c4 4.500 4 9.500 0 14M10 3c-4 4.500-4 9.500 0 14', connections: 'M8 6l1-1a4 4 0 0 1 6 6l-1.500 1.500M12 14l-1 1a4 4 0 0 1-6-6l1.500-1.500M8 12l4-4',
  settings: 'M3 6h8M15 6h2M3 14h2M9 14h8M13 4v4M7 12v4', search: 'M9 3.500a5.500 5.500 0 1 0 0 11 5.500 5.500 0 0 0 0-11zM13.200 13.200L17 17', more: 'M4 10h.01M10 10h.01M16 10h.01',
} as const;
type Icon = keyof typeof icons;
const Glyph = ({ name }: { name: Icon }) => <svg className={`glyph glyph-${name}`} width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d={icons[name]} /></svg>;

interface Item { page: string; name: string; icon: Icon }
const dashboard: Item = { page: '', name: 'Dashboard', icon: 'dashboard' }, pipelines: Item = { page: 'pipelines', name: 'Pipelines', icon: 'pipelines' }, runs: Item = { page: 'runs', name: 'Runs', icon: 'runs' }, cron: Item = { page: 'cron', name: 'Cron jobs', icon: 'cron' };
const groups: [string | null, Item[]][] = [
  [null, [dashboard]], ['Results', [pipelines, runs, { page: 'suite', name: 'Tests', icon: 'suite' }]], ['Health', [cron, { page: 'services', name: 'Services', icon: 'services' }]],
  ['Reference', [{ page: 'docs', name: 'API docs', icon: 'docs' }, { page: 'rules', name: 'UK rules', icon: 'rules' }, { page: 'environments', name: 'Environments', icon: 'environments' }]],
];
const foot: Item[] = [{ page: 'connections', name: 'Connections', icon: 'connections' }, { page: 'settings', name: 'Settings', icon: 'settings' }];
const every = [...groups.flatMap(g => g[1]), ...foot];
/** One test belongs to the run it was in. */
const menuPage = (page: string) => (page === 'tests' ? 'runs' : every.some(i => i.page === page) ? page : '');
export const pageName = (page: string) => (page === 'tests' ? 'Test' : every.find(i => i.page === page)?.name ?? 'Dashboard');

export function ThemePicker() {
  const [theme, set] = useState<Theme>(currentTheme);
  // The menu is there twice, once for phones.
  useEffect(() => { const seen = new MutationObserver(() => set(currentTheme())); seen.observe(document.documentElement, { attributeFilter: ['data-theme'] }); return () => seen.disconnect(); }, []);
  return <div className="theme-picker" role="group" aria-label="Colours">{(Object.keys(themes) as Theme[]).map(t => <button key={t} title={themes[t][0]} aria-label={themes[t][0]} aria-pressed={theme === t} onClick={() => setTheme(t)}><i style={{ background: `linear-gradient(135deg, ${themes[t][1]} 50%, ${themes[t][2]} 50%)` }} /></button>)}</div>;
}

function Links({ page, fresh, items }: { page: string; fresh: number; items: Item[] }) {
  return items.map(i => <a key={i.page} href={`#/${i.page}`} aria-current={menuPage(page) === i.page ? 'page' : undefined}><Glyph name={i.icon} /><span>{i.name}</span>{i.page === 'pipelines' && fresh > 0 && <span className="badge" title={`${plural(fresh, 'new build')} with test reports`}>{fresh}<span className="sr"> new</span></span>}</a>);
}
function Menu({ page, fresh, updates }: { page: string; fresh: number; updates: Updates }) {
  return <>
    <nav aria-label="Main">{groups.map(([name, items]) => <div key={name ?? ''}>{name && <p>{name}</p>}<Links page={page} fresh={fresh} items={items} /></div>)}</nav>
    <div className="side-foot"><Links page={page} fresh={0} items={foot} /><ThemePicker /><VersionLine updates={updates} /></div>
  </>;
}

export function Shell({ page, fresh, updates, onUpdate, onSearch }: { page: string; fresh: number; updates: Updates; onUpdate: () => void; onSearch: () => void }) {
  const more = useRef<HTMLDialogElement>(null), tabs = [dashboard, pipelines, cron, runs];
  useEffect(() => { const close = () => more.current?.close(); addEventListener('hashchange', close); return () => removeEventListener('hashchange', close); }, []);
  return <>
    <a className="skip" href="#content" onClick={e => { e.preventDefault(); document.getElementById('content')?.focus(); }}>Skip to the page</a>
    <aside className="side">
      <a className="brand" href="#/"><Logo />Proscenium</a>
      <button className="search-button" onClick={onSearch}><Glyph name="search" /><span>Search</span><kbd>Ctrl K</kbd></button>
      <UpdateButton status={updates.status} onOpen={onUpdate} />
      <Menu page={page} fresh={fresh} updates={updates} />
    </aside>
    <header className="phone-bar"><a className="brand" href="#/"><Logo />Proscenium</a><UpdateButton short status={updates.status} onOpen={onUpdate} /><button className="icon" aria-label="Search" onClick={onSearch}><Glyph name="search" /></button></header>
    <nav className="phone-tabs" aria-label="Main">{<Links page={page} fresh={fresh} items={tabs} />}<button aria-current={!tabs.some(t => t.page === menuPage(page)) ? 'page' : undefined} onClick={() => more.current?.showModal()}><Glyph name="more" /><span>More</span></button></nav>
    <dialog ref={more} className="phone-menu" aria-label="Menu" onClick={e => { if (e.target === e.currentTarget) e.currentTarget.close(); }}><div><Menu page={page} fresh={fresh} updates={updates} /><button className="button quiet" onClick={() => more.current?.close()}>Close</button></div></dialog>
  </>;
}

interface Hit { key: string; group: string; href: string; name: string; detail?: string; mark?: FoundTest['outcome'] }
/** Finds a page, pipeline, run, cron dashboard or test by name. */
export function Search({ pipelines, onClose }: { pipelines: PipelineStatus[]; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null), list = useRef<HTMLUListElement>(null);
  const [text, setText] = useState(''), [asked, setAsked] = useState(''), [at, setAt] = useState(0);
  const { data: all } = useApi<RunSummary[]>('/api/runs'), { data: boards } = useApi<{ dashboards: CronDashboard[] }>('/api/cron');
  const { data: tests } = useApi<FoundTest[]>(asked.length > 1 ? `/api/search?q=${encodeURIComponent(asked)}` : null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => { const timer = setTimeout(() => setAsked(text.trim()), 150); return () => clearTimeout(timer); }, [text]);
  const q = text.trim().toLowerCase(), has = (...names: (string | null)[]) => names.some(n => n?.toLowerCase().includes(q));
  const hits: Hit[] = [
    ...pipelines.filter(p => has(p.name, p.label)).slice(0, 6).map(p => ({ key: p.id, group: 'Pipelines', href: `#/pipelines/${p.id}`, name: p.name })),
    ...every.filter(i => has(i.name)).map(i => ({ key: `page${i.page}`, group: 'Pages', href: `#/${i.page}`, name: i.name })),
    ...(q ? (tests ?? []).map(t => ({ key: `t${t.id}`, group: 'Tests', href: `#/tests/${t.id}`, name: t.title, detail: `${t.file}${t.project ? `, ${t.project}` : ''}. ${outcomeLabel[t.outcome]} in ${t.run}`, mark: t.outcome })) : []),
    ...(q ? (all ?? []).filter(r => has(r.name, r.branch)).slice(0, 5).map(r => ({ key: r.id, group: 'Runs', href: `#/runs/${r.id}`, name: r.name })) : []),
    ...(q ? (boards?.dashboards ?? []).filter(d => has(d.name)).slice(0, 5).map(d => ({ key: d.id, group: 'Cron dashboards', href: `#/cron/${d.id}`, name: d.name })) : []),
  ];
  const chosen = Math.min(at, hits.length - 1);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); }, [chosen]);
  const open = (h: Hit) => { dialog.current?.close(); location.hash = h.href; };
  return <dialog ref={dialog} className="search" aria-label="Search" onClose={onClose} onClick={e => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
    <div>
      <label><Glyph name="search" /><input autoFocus type="search" role="combobox" aria-expanded="true" aria-controls="found" aria-activedescendant={hits[chosen] && `hit-${chosen}`} aria-label="Search" placeholder="Find a pipeline, test, run or page" value={text} onChange={e => { setText(e.target.value); setAt(0); }}
        onKeyDown={e => { const by = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0; if (by && hits.length) { e.preventDefault(); setAt((chosen + by + hits.length) % hits.length); } else if (e.key === 'Escape') { e.preventDefault(); dialog.current?.close(); } else if (e.key === 'Enter' && hits[chosen]) { e.preventDefault(); open(hits[chosen]); } }} /></label>
      <ul ref={list} id="found" role="listbox" aria-label="Results">{hits.map((h, i) => <li key={h.key} id={`hit-${i}`} role="option" aria-selected={i === chosen} onPointerMove={() => setAt(i)} onClick={() => open(h)}>
        {(i === 0 || hits[i - 1].group !== h.group) && <small className="group">{h.group}</small>}<span>{h.mark && <Mark outcome={h.mark} />}<span>{h.name}{h.detail && <small>{h.detail}</small>}</span></span></li>)}</ul>
      {!hits.length && <p className="faint" role="status">Nothing matches “{text.trim()}”.</p>}
    </div>
  </dialog>;
}
