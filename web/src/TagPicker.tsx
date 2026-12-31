import { useEffect, useId, useRef, useState } from 'react';
import type { DatadogTags, TagChoice } from '../../shared/types.ts';
import { useApi } from './api.ts';

const MOST = 100;
interface Props { label: string; all: string; options: string[]; value: string[]; many?: boolean; note?: string | null; loading?: boolean; onChange: (value: string[]) => void }

/** A dropdown that can be searched, and takes a value that isn't listed. */
export function TagPicker({ label, all, options, value, many, note, loading, onChange }: Props) {
  const [open, setOpen] = useState(false);
  const [find, setFind] = useState('');
  const box = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('focusin', away); };
  }, [open]);
  const close = () => { setOpen(false); setFind(''); button.current?.focus(); };
  const pick = (v: string) => {
    if (many) return onChange(value.includes(v) ? value.filter(x => x !== v) : [...value, v]);
    onChange(v ? [v] : []);
    close();
  };
  const q = find.trim(), listed = [...new Set([...value, ...options])];
  const matches = listed.filter(o => o.toLowerCase().includes(q.toLowerCase()));
  const own = q && !/["\\{}()*,\s]/.test(q) && !listed.some(o => o.toLowerCase() === q.toLowerCase()) ? q : null;
  return <div className="picker" ref={box} onKeyDown={e => {
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); if (e.target.type === 'search') { const first = matches.length && q ? matches[0] : own; if (first) { pick(first); setFind(''); } } else pick(e.target.value); }
  }}>
    <button type="button" ref={button} className={value.length ? 'on' : ''} aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => (open ? close() : setOpen(true))}><span className="sr">{label}: </span><span>{!value.length ? all : value.length < 3 ? value.join(', ') : `${value.length} chosen`}</span><svg width="10" height="6" viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" /></svg></button>
    {open && <div className="picker-list" id={id} role="group" aria-label={label}>
      <input type="search" autoFocus value={find} onChange={e => setFind(e.target.value)} placeholder="Find or type one" aria-label={`Find: ${label}`} autoComplete="off" spellCheck={false} />
      <ul>
        {!q && <li><label><input type={many ? 'checkbox' : 'radio'} name={id} value="" checked={!value.length} onChange={() => (many ? onChange([]) : pick(''))} />{all}</label></li>}
        {matches.slice(0, MOST).map(o => <li key={o}><label><input type={many ? 'checkbox' : 'radio'} name={id} value={o} checked={value.includes(o)} onChange={() => pick(o)} />{o}</label></li>)}
        {own && <li><button type="button" className="link" onClick={() => { pick(own); setFind(''); }}>Use “{own}”</button></li>}
      </ul>
      {matches.length > MOST && <p>Showing the first {MOST}. Type to narrow them down.</p>}
      {loading ? <p role="status">Asking Datadog…</p> : note && <p>{note}</p>}
    </div>}
  </div>;
}

/** Chooses a Datadog environment and services from the ones that exist. */
export function TagPickers({ value, onChange, start }: { value: TagChoice; onChange: (v: TagChoice) => void; /** What to say when no environment is chosen. */ start?: string }) {
  const { data, error } = useApi<DatadogTags>('/api/datadog/tags');
  const services = (data?.services ?? []).filter(s => !value.env || !s.envs.length || s.envs.includes(value.env)).map(s => s.name);
  const about = (found: number) => error ?? (data?.problems.length ? `${found ? 'Some may be missing. ' : ''}${data.problems.join(' ')}` : data && !found ? 'Datadog hasn’t seen any in the last day.' : null);
  const loading = !data && !error;
  return <div className="pickers">
    <TagPicker label="Environment" all={start ?? 'All environments'} options={data?.envs ?? []} value={value.env ? [value.env] : []} loading={loading} note={about(data?.envs.length ?? 0)} onChange={v => onChange({ ...value, env: v[0] ?? null })} />
    <TagPicker label="Services" all="All services" many options={services} value={value.services} loading={loading} note={about(services.length)} onChange={v => onChange({ ...value, services: v })} />
  </div>;
}

export const tagText = ({ env, services }: TagChoice) => [env, ...services.slice(0, 2), services.length > 2 && `${services.length - 2} more`].filter(Boolean).join(', ');
