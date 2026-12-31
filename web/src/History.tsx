import { useState } from 'react';
import type { RunSummary } from '../../shared/types.ts';
import { plural, when } from './api.ts';
import { Mark, useWidth } from './bits.tsx';

const H = 190, TOP = 20, BOTTOM = 26, LEFT = 34;

/** Failed and flaky tests per run, oldest on the left. */
const fit = (text: string, room: number) => (text.length > room ? `${text.slice(0, Math.floor(room) - 1)}…` : text);
/** How much of the start every name shares, in whole words, so labels can leave it out. */
function sharedStart(names: string[]): number {
  const [first = ''] = names;
  let n = 0;
  while (n < first.length && names.every(x => x[n] === first[n])) n++;
  return names.length > 1 && n < first.length ? first.lastIndexOf(' ', n - 1) + 1 : 0;
}

export function HistoryChart({ runs, bare }: { runs: RunSummary[]; /** For inside a tile, which has a heading of its own. */ bare?: boolean }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const shown = runs.slice(0, 40).reverse();
  const max = Math.max(1, ...shown.map(r => r.counts.failed + r.counts.flaky));
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find(s => max / s <= 4) ?? Math.ceil(max / 4);
  const ceiling = Math.ceil(max / step) * step;
  const plot = H - TOP - BOTTOM;
  const y = (v: number) => TOP + plot * (1 - v / ceiling);
  const slot = Math.min(260, (width - LEFT - 12) / Math.max(shown.length, 1));
  const bar = Math.min(24, slot * 0.6);
  const top = (x: number, v0: number, v1: number) => { const a = y(v0), b = y(v1), r = Math.min(4, a - b); return `M${x} ${a}V${b + r}q0 ${-r} ${r} ${-r}h${bar - 2 * r}q${r} 0 ${r} ${r}V${a}Z`; };
  const shared = sharedStart(shown.map(r => r.name));
  const over = hover === null ? null : shown[hover];

  return (
    <figure className="history">
      <figcaption>{!bare && <h2>Failed and flaky tests by run</h2>}<ul className="legend"><li><Mark outcome="failed" />Failed</li><li><Mark outcome="flaky" />Flaky</li></ul></figcaption>
      <div ref={ref} className="plot">
        {width > 0 && <svg width={width} height={H} role="group" aria-label="Failed and flaky tests in each run. The same numbers are on the Runs page.">
          {Array.from({ length: ceiling / step + 1 }, (_, i) => i * step).map(v => <g key={v}><path d={`M${LEFT} ${Math.round(y(v)) + 0.5}H${width}`} className="grid" /><text x={LEFT - 10} y={y(v) + 4} textAnchor="end" className="tick">{v.toLocaleString('en')}</text></g>)}
          {shown.map((r, i) => {
            const x = LEFT + 12 + slot * i + (slot - bar) / 2;
            const { failed, flaky } = r.counts;
            const gap = failed && flaky ? 2 : 0;
            return (
              <a key={r.id} href={`#/runs/${r.id}`} aria-label={`${r.name}: ${failed} failed, ${flaky} flaky`} className={hover === null || hover === i ? '' : 'dim'} onPointerEnter={() => setHover(i)} onPointerLeave={() => setHover(null)} onFocus={() => setHover(i)} onBlur={() => setHover(null)}>
                <rect x={LEFT + 12 + slot * i} y={0} width={slot} height={H} className="hit" />
                {failed > 0 && (flaky ? <rect x={x} y={y(failed)} width={bar} height={y(0) - y(failed)} className="failed" /> : <path d={top(x, 0, failed)} className="failed" />)}
                {flaky > 0 && <path d={top(x, failed, failed + flaky)} transform={`translate(0 ${-gap})`} className="flaky" />}
                {!failed && !flaky && <rect x={x} y={y(0) - 2} width={bar} height={2} className="none" />}
                {slot > 74 && <text x={x + bar / 2} y={H - 6} textAnchor="middle" className="tick">{fit(r.name.slice(shared), slot / 7.4)}</text>}
              </a>
            );
          })}
        </svg>}
        {over && hover !== null && <div className="tip" style={{ left: Math.min(Math.max(LEFT + 12 + slot * (hover + 0.5), 130), width - 130), top: y(over.counts.failed + over.counts.flaky) - 8 }}>
          <strong>{over.name}</strong><span>{when(over.startedAt)}</span>
          <span><Mark outcome="failed" size={12} />{over.counts.failed} failed</span><span><Mark outcome="flaky" size={12} />{over.counts.flaky} flaky</span><span>{plural(over.causes, 'pattern')}</span>
        </div>}
      </div>
    </figure>
  );
}
