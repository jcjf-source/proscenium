import { memo, useMemo, useState } from 'react';
import type { Cause, TestSummary } from '../../shared/types.ts';
import { outcomeLabel } from './api.ts';
import { Headline, Mark, useWidth } from './bits.tsx';
import { cellSize, shortFile, toRows } from './mapLayout.ts';

interface Hover { test: TestSummary; x: number; y: number }

const Cells = memo(function Cells({ tests, cell, selected, onHover }: { tests: TestSummary[]; cell: number; selected: string | null; onHover: (t: TestSummary | null, el?: Element) => void }) {
  const gap = cell > 16 ? 4 : cell > 10 ? 3 : 2;
  return <div className="cells" style={{ gap }}>{tests.map(t => {
    const failing = t.outcome === 'failed' || t.outcome === 'flaky';
    // Only failing tests are tab stops. The rest are reachable from the test list.
    return <a key={t.id} href={`#/tests/${t.id}`} tabIndex={failing ? 0 : -1} className={selected && t.fingerprint !== selected ? 'off' : ''} aria-label={`${outcomeLabel[t.outcome]}: ${t.title}${t.project && `, ${t.project}`}`}
      onPointerEnter={e => onHover(t, e.currentTarget)} onPointerLeave={() => onHover(null)} onFocus={e => onHover(t, e.currentTarget)} onBlur={() => onHover(null)}><Mark outcome={t.outcome} size={cell - gap} /></a>;
  })}</div>;
});

/** Every test in the run as a cell, one row per spec file. */
export function TestMap({ tests, causes, selected }: { tests: TestSummary[]; causes: Cause[]; selected: Cause | null }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<Hover | null>(null);
  const rows = useMemo(() => toRows([...tests]), [tests]);
  const stacked = width < 460;
  const cell = useMemo(() => cellSize(rows, Math.max(80, stacked ? width : width - 176), 620), [rows, width, stacked]);
  const headlines = useMemo(() => new Map(causes.map(c => [c.fingerprint, c.headline])), [causes]);
  const onHover = useMemo(() => (test: TestSummary | null, el?: Element) => {
    if (!test || !el || !ref.current) return setHover(null);
    const a = el.getBoundingClientRect(), b = ref.current.getBoundingClientRect();
    setHover({ test, x: a.left - b.left + a.width / 2, y: a.top - b.top });
  }, [ref]);

  return (
    <div ref={ref} className={`test-map ${stacked ? 'stacked' : ''}`} role="group" aria-label="Every test in this run, by file. The full list is under All tests.">
      {width > 0 && rows.map(r => <div key={r.title} className="map-row">
        <span className={r.failed ? 'failing' : ''} title={r.title}>{r.name}</span>
        <Cells tests={r.tests} cell={cell} selected={selected?.fingerprint ?? null} onHover={onHover} />
        <small>{r.tests.length.toLocaleString('en')}</small>
      </div>)}
      {hover && <div className="tip" style={{ left: Math.min(Math.max(hover.x, 150), Math.max(width - 150, 150)), top: hover.y - 8 }}>
        <strong>{hover.test.title}</strong>
        <span><Mark outcome={hover.test.outcome} size={12} />{outcomeLabel[hover.test.outcome]} · {shortFile(hover.test.file)}{hover.test.project && ` · ${hover.test.project}`}</span>
        {hover.test.fingerprint && <span className="why"><Headline text={headlines.get(hover.test.fingerprint) ?? ''} /></span>}
      </div>}
    </div>
  );
}
