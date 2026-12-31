import { useCallback, useEffect, useState } from 'react';

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try { res = await fetch(path, init); } catch { throw new Error('Proscenium isn’t responding. Check that it’s still running in your terminal.'); }
  const body = await res.json().catch(() => null) as (T & { error?: string; hosts?: string[] }) | null;
  if (!res.ok || !body) throw Object.assign(new Error(body?.error ?? `The request failed (HTTP ${res.status}).`), { hosts: body?.hosts });
  return body;
}

/** Nothing is fetched while the path is null. */
export function useApi<T>(path: string | null) {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string | null }>({ path, data: null, error: null });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (path === null) return;
    const abort = new AbortController();
    api<T>(path, { signal: abort.signal }).then(
      data => { if (!abort.signal.aborted) setState({ path, data, error: null }); },
      (e: Error) => { if (!abort.signal.aborted) setState({ path, data: null, error: e.message }); },
    );
    return () => abort.abort();
  }, [path, version]);
  const reload = useCallback(() => setVersion(v => v + 1), []);
  const current = state.path === path;
  return { data: current ? state.data : null, error: current ? state.error : null, reload };
}

export function upload(url: string, file: File, onProgress: (fraction: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      if (xhr.status < 300) return resolve();
      let message = `${file.name} couldn’t be uploaded.`;
      try { message = JSON.parse(xhr.responseText).error ?? message; } catch { /* keep the default */ }
      reject(new Error(message));
    };
    xhr.onerror = () => reject(new Error(`${file.name} couldn’t be uploaded. Check that Proscenium is still running.`));
    xhr.send(file);
  });
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
export const duration = (ms: number) => {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
export const when = (ms: number) => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};
export const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${Math.round(n / 1024)} KB` : n < 100 * 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : n < 1024 ** 3 ? `${Math.round(n / 1024 ** 2)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`);
export const timeLeft = (s: number) => (s < 8 ? 'A few seconds left' : s < 55 ? `About ${Math.ceil(s / 5) * 5} seconds left` : s < 3300 ? `About ${plural(Math.round(s / 60), 'minute')} left` : `About ${plural(Math.round(s / 3600), 'hour')} left`);
export const outcomeLabel = { passed: 'Passed', failed: 'Failed', flaky: 'Flaky', skipped: 'Skipped' } as const;
export const sourceLabel = { blob: 'Blob report', html: 'HTML report', json: 'JSON report' } as const;
