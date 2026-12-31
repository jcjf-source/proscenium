import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Counts, Outcome } from '../../shared/types.ts';
import { outcomeLabel, plural } from './api.ts';

export function Mark({ outcome, size = 14 }: { outcome: Outcome; size?: number }) {
  return (
    <svg className={`mark ${outcome}`} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true">
      {outcome === 'failed' && <><rect x="0.500" y="0.500" width="13" height="13" rx="3.500" className="fill" />{size >= 11 && <path d="M4.500 4.500l5 5m0-5l-5 5" className="cut" />}</>}
      {outcome === 'flaky' && <rect x="2" y="2" width="10" height="10" rx="3" className="ring" />}
      {outcome === 'passed' && <rect x="1.500" y="1.500" width="11" height="11" rx="3" className="fill" />}
      {outcome === 'skipped' && <rect x="2" y="2" width="10" height="10" rx="3" className="thin" />}
    </svg>
  );
}

export function Logo({ size = 24 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"><g fill="currentColor"><rect x="1" y="1" width="10" height="10" rx="2.800" /><rect x="1" y="13" width="10" height="10" rx="2.800" /><rect x="13" y="13" width="10" height="10" rx="2.800" /></g><rect x="13" y="1" width="10" height="10" rx="2.800" className="brand-spot" /></svg>;
}

/** Sets locators and code in monospace inside an otherwise plain sentence. */
export function Headline({ text }: { text: string }) {
  const start = text.search(/(?:page\.)?(?:getBy\w+|locator|frameLocator)\(/);
  if (start === -1) return <>{text}</>;
  let depth = 0;
  let end = start;
  for (; end < text.length; end++) {
    if (text[end] === '(') depth++;
    if (text[end] === ')' && --depth === 0 && !/^\)\.\w/.test(text.slice(end))) { end++; break; }
  }
  return <>{text.slice(0, start)}<code>{text.slice(start, end)}</code>{text.slice(end)}</>;
}

const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

export function Ansi({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let classes = new Set<string>();
  let last = 0;
  const push = (s: string) => { if (s) out.push(classes.size ? <span key={out.length} className={[...classes].join(' ')}>{s}</span> : s); };
  for (const m of text.matchAll(/\u001b\[([0-9;]*)m/g)) {
    push(text.slice(last, m.index));
    last = m.index + m[0].length;
    classes = new Set(classes);
    for (const code of (m[1] || '0').split(';').map(Number)) {
      if (code === 0) classes.clear();
      else if (code === 22) { classes.delete('a1'); classes.delete('a2'); }
      else if (code === 39) { for (const c of [...classes]) if (c.length === 3) classes.delete(c); }
      else if (code < 3 || (code >= 30 && code <= 37) || code === 90) { if (code >= 30) for (const c of [...classes]) if (c.length === 3) classes.delete(c); classes.add(`a${code}`); }
    }
  }
  push(text.slice(last));
  return <>{out}</>;
}

/** Splits a Playwright error into what happened, the code around it, and the stack. */
export function splitError(message: string) {
  const lines = message.replace(/\r/g, '').split('\n');
  const plain = lines.map(strip);
  const frameAt = plain.findIndex(l => /^\s*>?\s*\d+ \|/.test(l));
  const stackAt = plain.findIndex(l => /^\s*at .+:\d+:\d+\)?$/.test(l));
  const firstCut = [frameAt, stackAt].filter(i => i >= 0).sort((a, b) => a - b)[0] ?? lines.length;
  return {
    summary: lines.slice(0, firstCut).join('\n').trimEnd(),
    frame: frameAt >= 0 ? lines.slice(frameAt, stackAt > frameAt ? stackAt : undefined).join('\n').trimEnd() : null,
    stack: stackAt >= 0 ? plain.slice(stackAt).filter(l => /^\s*at /.test(l)).join('\n') : null,
  };
}

const order: Outcome[] = ['failed', 'flaky', 'passed', 'skipped'];
export function CountsBar({ counts }: { counts: Counts }) {
  const label = order.filter(o => counts[o]).map(o => `${counts[o]} ${outcomeLabel[o].toLowerCase()}`).join(', ');
  return <div className="counts-bar" role="img" aria-label={label} title={label}>{order.map(o => counts[o] > 0 && <i key={o} className={o} style={{ flexGrow: counts[o] }} />)}</div>;
}

export function Legend({ counts }: { counts?: Counts }) {
  return <ul className="legend">{order.filter(o => !counts || counts[o]).map(o => <li key={o}><Mark outcome={o} />{counts ? `${counts[o].toLocaleString('en')} ${outcomeLabel[o].toLowerCase()}` : outcomeLabel[o]}</li>)}</ul>;
}

export function Problem({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="problem" role="alert"><p>{message}</p>{retry && <button className="button quiet" onClick={retry}>Try again</button>}</div>;
}

export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

export const testCount = (c: Counts) => plural(c.passed + c.failed + c.flaky + c.skipped, 'test');
