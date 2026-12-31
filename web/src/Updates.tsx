import { useCallback, useEffect, useRef, useState } from 'react';
import type { UpdateStatus } from '../../shared/types.ts';
import { ago, api, size } from './api.ts';
import { Bar } from './Downloads.tsx';
import { Squares } from './Working.tsx';

export interface Updates { status: UpdateStatus | null; check: () => Promise<void>; install: () => Promise<void> }

export function useUpdates(): Updates {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const first = useRef<string | null>(null);
  const take = useCallback((next: UpdateStatus) => {
    // A different version is answering, so this page is out of date.
    if (first.current && first.current !== next.current) return location.reload();
    first.current = next.current;
    setStatus(next);
  }, []);
  const active = !!status && status.state !== 'idle';
  useEffect(() => {
    const look = () => void api<UpdateStatus>('/api/updates').then(take, () => { /* restarting, or stopped */ });
    look();
    const timer = setInterval(look, active ? 500 : 15 * 60_000);
    return () => clearInterval(timer);
  }, [active, take]);
  const check = useCallback(() => api<UpdateStatus>('/api/updates/check', { method: 'POST' }).then(take), [take]);
  const install = useCallback(() => api<UpdateStatus>('/api/updates/install', { method: 'POST' }).then(take), [take]);
  return { status, check, install };
}

/** Release notes are plain bullet points. Anything else is shown as it is. */
function Notes({ text }: { text: string }) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  return <ul className="notes">{lines.map((l, i) => <li key={i} className={/^[-*] /.test(l) ? undefined : 'plain'}>{l.replace(/^[-*#]+ /, '')}</li>)}</ul>;
}

export function UpdateBanner({ status, onOpen }: { status: UpdateStatus | null; onOpen: () => void }) {
  const [later, setLater] = useState(() => localStorage.getItem('update-later'));
  if (!status || status.state !== 'idle') return null;
  if (status.error) return <div className="update-bar" role="status"><span>{status.error}</span>{status.latest && <button className="link" onClick={onOpen}>See the update</button>}</div>;
  if (!status.latest || later === status.latest.version) return null;
  const { version } = status.latest;
  return <div className="update-bar" role="status"><span>Proscenium {version} is available.</span><button className="link" onClick={onOpen}>See what’s new</button><button className="link" onClick={() => { localStorage.setItem('update-later', version); setLater(version); }}>Not now</button></div>;
}

export function UpdateDialog({ updates: { status, install }, onClose }: { updates: Updates; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  if (!status?.latest) return null;
  const { latest, state, received } = status;
  const working = state !== 'idle';
  const start = async () => { setProblem(null); try { await install(); } catch (e) { setProblem((e as Error).message); } };
  const words = { idle: '', downloading: 'Downloading', unpacking: 'Checked. Unpacking the new version', restarting: 'Restarting. This page will reload by itself' }[state];
  const fraction = state === 'downloading' && latest.size ? received / latest.size : null;
  return (
    <dialog ref={dialog} className="import" aria-labelledby="update-title" onClose={onClose} onCancel={e => { if (working) e.preventDefault(); }}>
      <form onSubmit={e => { e.preventDefault(); if (!working) void start(); }}>
        <h2 id="update-title">{working ? `Updating to ${latest.version}` : `What’s new in ${latest.version}`}</h2>
        {working ? <div className="download">
          <div className="download-top"><span role="status">{words}</span>{fraction !== null && <b>{Math.floor(fraction * 100)}%</b>}</div>
          <Bar value={fraction} label="Update" />
          {state === 'downloading' && latest.size && <div className="download-meta"><span>{size(received)} of {size(latest.size)}</span></div>}
        </div> : <>
          <Notes text={latest.notes} />
          <p className="faint">{status.canInstall ? <>You have {status.current}. Your settings and runs are kept, and Proscenium restarts when it’s ready.</> : <>This copy runs from the source code, so update it with <code>git pull</code>, <code>npm install</code> and <code>npm run build</code>. Or switch to the <a href={latest.page} target="_blank" rel="noreferrer">download</a>, which updates itself.</>}</p>
        </>}
        {(problem ?? status.error) && !working && <p className="error" role="alert">{problem ?? status.error}</p>}
        {!working && <footer><button type="button" className="button quiet" onClick={() => dialog.current?.close()}>{status.canInstall ? 'Not now' : 'Close'}</button>{status.canInstall && <button className="button">{status.error || problem ? 'Try again' : 'Update'}{latest.size && <small>{size(latest.size)}</small>}</button>}</footer>}
      </form>
    </dialog>
  );
}

/** Always in the menu while there's a newer version, even after “Not now”. */
export function UpdateButton({ status, onOpen, short }: { status: UpdateStatus | null; onOpen: () => void; short?: boolean }) {
  if (!status?.latest) return null;
  const working = status.state !== 'idle';
  return <button className="button accent update-button" onClick={onOpen}>{working ? <Squares size={16} /> : <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.500v8M4.500 7.500L8 11l3.500-3.500M3 13.500h10" /></svg>}{working ? 'Updating…' : short ? <>Update<span className="sr"> to {status.latest.version}</span></> : `Update to ${status.latest.version}`}</button>;
}

/** The version at the foot of the menu, with a way to look for a newer one. */
export function VersionLine({ updates: { status, check } }: { updates: Updates }) {
  const [look, setLook] = useState<'busy' | 'done' | 'failed' | null>(null);
  if (!status) return null;
  const go = async () => { setLook('busy'); try { await check(); setLook('done'); } catch { setLook('failed'); } };
  const failed = look === 'failed' || (look === 'done' && !!status.problem);
  return <div className="version-line"><span>Version {status.current}</span>
    {status.enabled && !status.latest && <button className="link" disabled={look === 'busy'} onClick={() => void go()}>{look === 'busy' ? 'Checking…' : failed ? 'Try again' : 'Check for updates'}</button>}
    <span role="status">{failed ? status.problem ?? 'Couldn’t check for updates.' : look === 'done' && !status.latest ? 'You have the latest version.' : ''}</span></div>;
}

/** The version, on the Connections page. */
export function VersionInfo({ updates: { status, check }, onOpen }: { updates: Updates; onOpen: () => void }) {
  const [busy, setBusy] = useState(false);
  if (!status) return null;
  const look = async () => { setBusy(true); try { await check(); } catch { /* the page says so elsewhere */ } finally { setBusy(false); } };
  return (
    <section className="version">
      <h2>Version</h2>
      <div><p><strong>Proscenium {status.current}</strong><br /><span className="faint">{!status.enabled ? 'Checking for updates is turned off in .env.' : status.latest ? `${status.latest.version} is available.` : status.problem ?? (status.checkedAt ? `Up to date. Checked ${ago(status.checkedAt)}.` : 'Not checked yet.')}</span></p>
        {status.latest ? <button className="button" onClick={onOpen}>See the update</button> : status.enabled && <button className="button quiet" disabled={busy} onClick={() => void look()}>{busy ? 'Checking…' : 'Check for updates'}</button>}</div>
    </section>
  );
}
