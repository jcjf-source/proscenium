import { useCallback, useEffect, useRef, useState } from 'react';
import type { Download } from '../../shared/types.ts';
import { api, plural, size, timeLeft } from './api.ts';

const isActive = (d: Download) => d.state !== 'done' && d.state !== 'failed';

export interface Downloads { list: Download[]; start: (source: string, builds: number[]) => Promise<void>; remove: (id: string) => Promise<void> }

/** Follows the server's download queue, which carries on whichever page is open. */
export function useDownloads(): Downloads {
  const [list, setList] = useState<Download[]>([]);
  const latest = useRef(0);
  const ask = useCallback(async (path: string, init?: RequestInit) => {
    const turn = ++latest.current;
    const next = await api<Download[]>(path, init);
    // A slow answer mustn't overwrite a newer one.
    if (turn === latest.current) setList(next);
  }, []);
  const busy = list.some(isActive);
  useEffect(() => {
    const look = () => void ask('/api/downloads').catch(() => { /* the page says so elsewhere */ });
    look();
    const timer = setInterval(look, busy ? 400 : 10_000);
    return () => clearInterval(timer);
  }, [ask, busy]);
  const start = useCallback((source: string, builds: number[]) => ask('/api/downloads', { method: 'POST', body: JSON.stringify({ source, builds }) }), [ask]);
  const remove = useCallback((id: string) => ask(`/api/downloads/${id}`, { method: 'DELETE' }), [ask]);
  return { list, start, remove };
}

/** How far along a download is, from 0 to 1, or null when Azure DevOps doesn't say how big it is. */
export function fractionOf({ files, state }: Download) {
  if (state === 'reading') return 1;
  if (!files.length || files.some(f => f.total === null)) return null;
  const total = files.reduce((sum, f) => sum + f.total!, 0);
  if (!files.some(f => f.received)) return null;
  // Listed sizes are approximate, so don't claim to be finished early.
  return total ? Math.min(0.99, files.reduce((sum, f) => sum + f.received, 0) / total) : null;
}

export function Bar({ value, label, thin }: { value: number | null; label: string; thin?: boolean }) {
  return <div className={`meter${thin ? ' thin' : ''}${value === null ? ' unsure' : ''}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value === null ? undefined : Math.round(value * 100)}><i style={value === null ? undefined : { width: `${value * 100}%` }} /></div>;
}

const stage = (d: Download) => ({
  waiting: 'Waiting its turn', finding: 'Looking for reports', reading: d.files.length > 1 ? 'Downloaded. Putting the results together' : 'Downloaded. Reading the results', done: 'Ready', failed: 'Didn’t finish',
  downloading: !d.files.some(f => f.received || f.state === 'retrying') ? 'Waiting for Azure DevOps to start sending' : d.files.some(f => f.state === 'retrying') ? 'The connection dropped, so trying again' : d.files.length > 1 ? `Downloading ${d.files.length} reports` : 'Downloading the report',
}[d.state]);

export function DownloadProgress({ download: d, onRemove, compact }: { download: Download; onRemove: () => void; compact?: boolean }) {
  const fraction = fractionOf(d);
  const received = d.files.reduce((sum, f) => sum + f.received, 0);
  const total = d.files.every(f => f.total !== null) ? d.files.reduce((sum, f) => sum + f.total!, 0) : null;
  const moving = d.state === 'downloading' && received > 0;
  return (
    <div className={`download ${d.state}`}>
      <div className="download-top"><span role="status">{stage(d)}</span>{moving && fraction !== null && <b>{Math.floor(fraction * 100)}%</b>}</div>
      <Bar value={d.state === 'downloading' ? fraction : null} label={`${d.title}: ${stage(d)}`} />
      <div className="download-meta">
        {moving && <span>{size(received)}{total !== null ? ` of ${d.files.every(f => f.exact) ? '' : 'about '}${size(Math.max(total, received))}` : ' so far'}</span>}
        {moving && !!d.bytesPerSecond && <span>{size(d.bytesPerSecond)} a second</span>}
        {moving && d.secondsLeft !== null && <span>{timeLeft(d.secondsLeft)}</span>}
        {d.state !== 'reading' && <button className="link" onClick={onRemove}>Cancel</button>}
      </div>
      {!compact && d.state === 'downloading' && d.files.length > 1 && <ul className="download-files">{d.files.map(f => (
        <li key={f.name}><span>{f.name}</span><small>{f.state === 'done' ? size(f.received) : f.state === 'waiting' ? 'Next' : f.state === 'retrying' ? 'Trying again' : f.total ? `${Math.floor(Math.min(0.99, f.received / f.total) * 100)}%` : size(f.received)}</small>
          <Bar thin value={f.state === 'waiting' ? 0 : f.total ? Math.min(1, f.received / f.total) : null} label={f.name} /></li>
      ))}</ul>}
    </div>
  );
}

/** Keeps downloads in view on every page but Pipelines, which shows them in its own list. */
export function DownloadDock({ downloads: { list, remove } }: { downloads: Downloads }) {
  const current = list.find(d => isActive(d) && d.state !== 'waiting');
  const waiting = list.filter(d => d.state === 'waiting').length;
  const failed = list.filter(d => d.state === 'failed');
  const done = list.filter(d => d.state === 'done');
  if (!list.length) return null;
  const drop = (items: Download[]) => { for (const d of items) void remove(d.id).catch(() => { /* already gone */ }); };
  return (
    <aside className="dock" aria-label="Downloads">
      {current && <section><h2>{current.title}</h2><DownloadProgress compact download={current} onRemove={() => drop([current])} />{waiting > 0 && <p className="faint">{plural(waiting, 'more build')} after this. <a href="#/pipelines">See all</a></p>}</section>}
      {failed.length > 0 && <section><h2>{failed.length === 1 ? `${failed[0].title} didn’t import` : `${failed.length} builds didn’t import`}</h2><p className="error">{failed[0].error}</p><p><a href="#/pipelines">Try again in Pipelines</a> <button className="link" onClick={() => drop(failed)}>Dismiss</button></p></section>}
      {done.length > 0 && <section><h2>{done.length === 1 ? `${done[0].title} is ready` : `${done.length} builds are ready`}</h2><p><a className="button" href={done.length === 1 ? `#/runs/${done[0].runId}` : '#/runs'} onClick={() => drop(done)}>{done.length === 1 ? 'See the results' : 'See the runs'}</a> <button className="link" onClick={() => drop(done)}>Dismiss</button></p></section>}
    </aside>
  );
}
