import { useEffect, useState } from 'react';
import { Bar } from './Downloads.tsx';

/** The logo's four squares, lighting up in turn. */
export function Squares({ size = 18 }: { size?: number }) {
  return <svg className="squares" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">{[[1, 1], [13, 1], [13, 13], [1, 13]].map(([x, y]) => <rect key={`${x}${y}`} x={x} y={y} width="10" height="10" rx="2.800" />)}</svg>;
}

const clock = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };

/** For anything that can take more than a few seconds. The time still moves on computers with animations turned off. */
export function Working({ title, detail, value = null, since }: { title: string; detail?: string; /** From 0 to 1, or null when there's no telling. */ value?: number | null; since?: number }) {
  const [opened] = useState(Date.now), [now, setNow] = useState(opened);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return <div className="working">
    <div className="working-top"><Squares size={26} /><div role="status"><strong>{title}</strong>{detail && <p>{detail}</p>}</div><span className="working-time">{value !== null && <b>{Math.floor(value * 100)}%</b>}<span>{clock(now - (since ?? opened))}</span></span></div>
    <Bar value={value} label={title} />
  </div>;
}
