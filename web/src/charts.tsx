import { useId, useState } from 'react';
import type { Counts } from '../../shared/types.ts';
import { passRate, rateText } from '../../shared/pass.ts';
import type { Point } from '../../shared/rates.ts';
import { plural } from './api.ts';

const spot = (r: number, turn: number) => { const a = turn * 2 * Math.PI; return `${(50 + r * Math.sin(a)).toFixed(2)} ${(50 - r * Math.cos(a)).toFixed(2)}`; };
const arc = (r: number, from: number, to: number) => `M${spot(r, from)}A${r} ${r} 0 ${to - from > 0.5 ? 1 : 0} 1 ${spot(r, to)}`;

/** A ring with the failed share cut out of it. Without results it's dashed. */
export function Ring({ counts, bad, small = false }: { counts: Counts | null; bad?: boolean; small?: boolean }) {
  const rate = counts && passRate(counts), wide = small ? 15 : 10, r = 48 - wide / 2, gap = small ? 0.025 : 0.0125;
  // However few failed, there's always something to see.
  const lost = rate === null ? 0 : Math.min(1, Math.max((100 - rate) / 100, rate < 100 ? 0.017 : 0));
  return <svg className={`donut ${bad ? 'bad' : ''}`} viewBox="0 0 100 100" aria-hidden="true">
    {rate === null ? <circle cx="50" cy="50" r={r} className="unknown" strokeWidth={wide * 0.6} /> : !lost ? <circle cx="50" cy="50" r={r} className="good" strokeWidth={wide} /> : <>
      {lost + gap * 2 < 1 && <path d={arc(r, lost + gap, 1 - gap)} className="good" strokeWidth={wide} />}
      {lost > 0.99 ? <circle cx="50" cy="50" r={r} className="lost" strokeWidth={wide} /> : <path d={arc(r, 0, lost)} className="lost" strokeWidth={wide + 3} />}
    </>}
  </svg>;
}

/** A smooth line through every point, which never dips or rises past them. */
function curve(points: [number, number][]) {
  const slope = points.slice(1).map(([x, y], i) => (y - points[i][1]) / (x - points[i][0]));
  const lean = points.map((_, i) => (i === 0 ? slope[0] : i === points.length - 1 ? slope[i - 1] : slope[i - 1] * slope[i] <= 0 ? 0 : (2 * slope[i - 1] * slope[i]) / (slope[i - 1] + slope[i])));
  return points.map(([x, y], i) => {
    if (!i) return `M${x} ${y}`;
    const [px, py] = points[i - 1], third = (x - px) / 3;
    return `C${px + third} ${py + third * lean[i - 1]} ${x - third} ${y - third * lean[i]} ${x} ${y}`;
  }).join('');
}

export interface Spot { rate: number; label: string; detail: string; href?: string | null }
/** The pass rate over time, large. Point at it, or use the arrow keys, for each value. */
export function Ridge({ spots, mark, name }: { spots: Spot[]; mark: number | null; name: string }) {
  const id = useId(), [at, setAt] = useState<number | null>(null);
  if (spots.length < 2) return null;
  const low = Math.min(mark ?? 100, ...spots.map(s => s.rate)), room = Math.max(1, (100 - low) * 0.3), floor = Math.max(0, low - room), top = 100 + (100 - floor) * 0.05;
  const y = (rate: number) => ((top - rate) / (top - floor)) * 100, x = (i: number) => (i / (spots.length - 1)) * 100;
  const line = curve(spots.map((s, i) => [x(i), y(s.rate)])), last = spots.length - 1, shown = at === null ? null : spots[at];
  return <div className="ridge">
    <div className="ridge-plot" role="img" tabIndex={0} aria-label={`${name}, oldest first: ${spots.map(s => `${s.label} ${rateText(s.rate)}`).join(', ')}`}
      onPointerMove={e => { const box = e.currentTarget.getBoundingClientRect(); setAt(Math.max(0, Math.min(last, Math.round(((e.clientX - box.left) / box.width) * last)))); }} onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)}
      onKeyDown={e => { const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0; if (by) { e.preventDefault(); setAt(Math.max(0, Math.min(last, (at ?? last + (by < 0 ? 1 : 0)) + by))); } }}>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <defs><linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" className="fade-from" /><stop offset="1" className="fade-to" /></linearGradient></defs>
        <path d={`${line}L100 100L0 100Z`} fill={`url(#${id})`} />
        {mark !== null && mark < 100 && <path d={`M0 ${y(mark)}H100`} className="mark-line" />}
        <path d={line} className="line" />
      </svg>
      {mark !== null && mark < 100 && <span className="mark-name" style={{ top: `${y(mark)}%` }}>{mark}% pass mark</span>}
      <i className="now" style={{ left: `${x(at ?? last)}%`, top: `${y(spots[at ?? last].rate)}%` }} />
      {shown && <span className="ridge-tip" role="status" style={{ left: `clamp(80px, ${x(at!)}%, calc(100% - 80px))`, top: `${y(shown.rate)}%` }}><b>{rateText(shown.rate)}</b> {shown.label}<small>{shown.detail}</small></span>}
    </div>
    <p className="ridge-axis"><span>{spots[0].label}</span><span>{spots[last].label}</span></p>
  </div>;
}

/** A small version, for comparing pipelines side by side. All share one scale. */
export function Spark({ points, mark, floor, name }: { points: Point[]; mark: number; floor: number; name: string }) {
  const W = 268, H = 92, L = 34, R = 10, T = 8, B = 8, last = points.length - 1;
  const x = (i: number) => (last ? L + ((W - L - R) * i) / last : W - R), y = (rate: number) => T + ((100 - rate) / (100 - floor)) * (H - T - B);
  const known = points.flatMap((p, i) => { const rate = p.counts && passRate(p.counts); return rate === null ? [] : [{ i, rate, bad: p.state === 'bad' }]; });
  const day = (p: Point) => new Date(p.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return <>
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${name}, last ${plural(points.length, 'build')}, oldest first: ${points.map(p => p.text).join('; ')}`}>
      {[100, floor].map(v => <g key={v}><path d={`M${L} ${y(v)}H${W - R}`} className="edge" /><text x={L - 7} y={y(v) + 4}>{Math.round(v)}</text></g>)}
      {mark < 100 && mark > floor && <path d={`M${L} ${y(mark)}H${W - R}`} className="mark-line" />}
      {known.length > 1 && <><path d={`M${x(known[0].i)} ${y(floor)}${known.map(k => `L${x(k.i)} ${y(k.rate)}`).join('')}L${x(known.at(-1)!.i)} ${y(floor)}Z`} className="area" /><path d={`M${known.map(k => `${x(k.i)} ${y(k.rate)}`).join('L')}`} className="line" /></>}
      {known.map(k => (k.bad ? <rect key={k.i} x={x(k.i) - 4.5} y={y(k.rate) - 4.5} width="9" height="9" rx="2" className="bad"><title>{`${day(points[k.i])}: ${points[k.i].text}`}</title></rect> : k.i === last && <circle key={k.i} cx={x(k.i)} cy={y(k.rate)} r="4.5" className="dot" />))}
      {points.map((p, i) => !p.counts && p.state === 'bad' && <path key={p.key} d={`M${x(i) - 4} ${y((100 + floor) / 2) - 4}l8 8m0 -8l-8 8`} className="cross"><title>{`${day(p)}: ${p.text}`}</title></path>)}
    </svg>
    {points.length > 1 && <p className="spark-axis"><span>{day(points[0])}</span><span>{day(points[last])}</span></p>}
  </>;
}
