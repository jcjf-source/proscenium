import { useEffect, useRef, useState } from 'react';
import type { ImportResult } from '../../shared/types.ts';
import { api, plural, size, upload } from './api.ts';

export function ImportDialog({ files, onFiles, onClose, onDone }: { files: File[]; onFiles: (f: File[]) => void; onClose: () => void; onDone: (r: ImportResult) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [separate, setSeparate] = useState(false);
  const [name, setName] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = progress !== null;
  useEffect(() => { dialog.current?.showModal(); }, []);

  const start = async () => {
    setError(null);
    setProgress(0);
    let id: string | null = null;
    try {
      ({ id } = await api<{ id: string }>('/api/imports', { method: 'POST' }));
      const total = files.reduce((sum, f) => sum + f.size, 0) || 1;
      let done = 0;
      for (const f of files) {
        await upload(`/api/imports/${id}/files?name=${encodeURIComponent(f.name)}`, f, part => setProgress((done + part * f.size) / total));
        done += f.size;
        setProgress(done / total);
      }
      const result = await api<ImportResult>(`/api/imports/${id}/commit`, { method: 'POST', body: JSON.stringify({ separate: separate && files.length > 1, name }) });
      onDone(result);
    } catch (e) {
      if (id) void api(`/api/imports/${id}`, { method: 'DELETE' }).catch(() => {});
      setError((e as Error).message);
      setProgress(null);
    }
  };

  return (
    <dialog ref={dialog} className="import" aria-labelledby="import-title" onCancel={e => { if (busy) e.preventDefault(); }} onClose={onClose}>
      <form onSubmit={e => { e.preventDefault(); if (files.length && !busy) void start(); }}>
        <h2 id="import-title">Import a report</h2>
        <input ref={picker} type="file" multiple hidden accept=".zip,.json,.html" onChange={e => { onFiles([...files, ...(e.target.files ?? [])]); e.target.value = ''; }} />
        {files.length === 0 ? (
          <button type="button" className="drop" onClick={() => picker.current?.click()} autoFocus>
            <strong>Drop files here, or choose them</strong>
            <span>Blob reports, HTML reports, JSON reports, or a pipeline artifact zip with any of these inside</span>
          </button>
        ) : (
          <>
            <ul className="files">{files.map((f, i) => <li key={`${f.name}${i}`}><span>{f.name}</span><small>{size(f.size)}</small><button type="button" className="icon" disabled={busy} aria-label={`Remove ${f.name}`} onClick={() => onFiles(files.filter((_, n) => n !== i))}>×</button></li>)}</ul>
            {!busy && <button type="button" className="link" onClick={() => picker.current?.click()}>Add more files</button>}
          </>
        )}
        {files.length > 1 && (
          <fieldset disabled={busy}>
            <legend>These files are</legend>
            <label><input type="radio" checked={!separate} onChange={() => setSeparate(false)} />Shards of one run</label>
            <label><input type="radio" checked={separate} onChange={() => setSeparate(true)} />{plural(files.length, 'separate run')}</label>
          </fieldset>
        )}
        {files.length > 0 && !(separate && files.length > 1) && <label className="field">Name <span>(optional)</span><input value={name} disabled={busy} onChange={e => setName(e.target.value)} placeholder={files[0].name.replace(/\.(zip|json|html)$/i, '')} /></label>}
        {error && <p className="error" role="alert">{error}</p>}
        {busy && <div className="progress" role="status"><progress max={1} value={progress < 1 ? progress : undefined} /><span>{progress < 1 ? `Copying files, ${Math.round(progress * 100)}%` : 'Reading the report…'}</span></div>}
        <footer><button type="button" className="button quiet" disabled={busy} onClick={() => dialog.current?.close()}>Cancel</button><button className="button" disabled={busy || !files.length}>Import</button></footer>
      </form>
    </dialog>
  );
}
