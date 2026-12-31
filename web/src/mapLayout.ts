import type { Outcome, TestSummary } from '../../shared/types.ts';

export interface FileRow { name: string; title: string; tests: TestSummary[]; failed: number; flaky: number }

const rank: Record<Outcome, number> = { failed: 0, flaky: 1, passed: 2, skipped: 3 };
const MAX_ROWS = 24;
export const shortFile = (f: string) => f.split('/').pop()!.replace(/\.(spec|test)\.[cm]?[jt]sx?$/, '');

/** One row per spec file, worst first. Long lists fold the files with no failures into one row. */
export function toRows(tests: TestSummary[]): FileRow[] {
  const files = new Map<string, TestSummary[]>();
  for (const t of tests) {
    const list = files.get(t.file);
    if (list) list.push(t); else files.set(t.file, [t]);
  }
  const rows = [...files].map(([file, list]): FileRow => ({
    name: shortFile(file), title: file,
    tests: list.sort((a, b) => rank[a.outcome] - rank[b.outcome] || (a.fingerprint ?? '').localeCompare(b.fingerprint ?? '') || a.line - b.line),
    failed: list.filter(t => t.outcome === 'failed').length, flaky: list.filter(t => t.outcome === 'flaky').length,
  })).sort((a, b) => b.failed - a.failed || b.flaky - a.flaky || a.title.localeCompare(b.title));
  if (rows.length <= MAX_ROWS) return rows;
  const clean = rows.filter(r => !r.failed && !r.flaky);
  if (clean.length < 2) return rows;
  return [...rows.filter(r => r.failed || r.flaky), { name: `${clean.length} other files`, title: 'Files with no failed or flaky tests', tests: clean.flatMap(r => r.tests), failed: 0, flaky: 0 }];
}

/** The largest cell, gap included, that keeps the whole map within `maxHeight`. */
export function cellSize(rows: FileRow[], width: number, maxHeight: number): number {
  for (let cell = 28; cell > 8; cell--) {
    const perLine = Math.max(1, Math.floor(width / cell));
    if (rows.reduce((h, r) => h + Math.max(24, Math.ceil(r.tests.length / perLine) * cell) + 12, 0) <= maxHeight) return cell;
  }
  return 8;
}
