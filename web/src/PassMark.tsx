import { useState } from 'react';
import { api } from './api.ts';

/** Sets the percentage of tests that has to pass, for every pipeline or just one. */
export function PassMark({ mark, usual, own, pipeline, onSaved }: { mark: number; usual: number; own?: boolean; pipeline?: string; onSaved: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const value = Number(text), fine = text === null || (text.trim() !== '' && value >= 1 && value <= 100);
  const save = async (percent: number | null) => {
    setBusy(true); setProblem(null);
    try { await api('/api/pipelines/pass-mark', { method: 'PUT', body: JSON.stringify({ percent, pipeline }) }); setText(null); onSaved(); } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  };
  return <form className="pass-mark" onSubmit={e => { e.preventDefault(); if (fine && text !== null && !busy) void save(Math.round(value * 10) / 10); }}>
    <p><label htmlFor="pass-mark">{pipeline ? 'Failing when fewer than' : 'A pipeline is failing when fewer than'}</label> <input id="pass-mark" type="number" inputMode="decimal" min={1} max={100} step={0.1} value={text ?? mark} onChange={e => setText(Number(e.target.value) === mark && e.target.value !== '' ? null : e.target.value)} /> % of its tests pass
      {text !== null && <><button className="button" disabled={!fine || busy}>Save</button><button type="button" className="button quiet" onClick={() => { setText(null); setProblem(null); }}>Cancel</button></>}</p>
    {problem ? <p className="error" role="alert">{problem}</p> : !fine ? <small>Use a percentage from 1 to 100.</small>
      : pipeline ? <small>{own ? <>Set just for this pipeline. <button type="button" className="link" disabled={busy} onClick={() => void save(null)}>Use the usual {usual}%</button></> : 'The same as your other pipelines. Change it here to give this one its own.'}</small>
        : <small>{mark === 100 && text === null ? 'So one failed test is enough. ' : ''}Tests that passed on a retry count as passes. Skipped tests aren’t counted. A pipeline can have its own percentage on its page.</small>}
  </form>;
}
