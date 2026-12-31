import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestSummary } from '../shared/types.ts';
import { cellSize, toRows } from '../web/src/mapLayout.ts';

const make = (n: number, files: number): TestSummary[] => Array.from({ length: n }, (_, i) => ({
  id: i, file: `f${i % files}.spec.ts`, line: i, title: `t${i}`, path: [], project: '', durationMs: 1, attempts: 1,
  outcome: i % files === 3 && i % 2 ? 'failed' : i % files === 4 ? 'flaky' : 'passed', fingerprint: null,
}));

test('every test appears once, with the worst files and tests first', () => {
  for (const [n, files] of [[57, 7], [1500, 60], [1, 1]]) {
    const rows = toRows(make(n, files));
    assert.equal(new Set(rows.flatMap(r => r.tests.map(t => t.id))).size, n);
    assert.equal(rows.reduce((sum, r) => sum + r.tests.length, 0), n);
  }
  const rows = toRows(make(57, 7));
  assert.equal(rows[0].name, 'f3');
  assert.equal(rows[0].tests[0].outcome, 'failed');
  assert.equal(rows[1].name, 'f4');
});

test('long lists fold clean files into one row but never hide a failing one', () => {
  const rows = toRows(make(1500, 60));
  assert.deepEqual(rows.map(r => r.name), ['f3', 'f4', '58 other files']);
});

test('cells shrink as runs grow, and stay usable', () => {
  const small = cellSize(toRows(make(57, 7)), 480, 460);
  const large = cellSize(toRows(make(3000, 14)), 480, 460);
  assert.equal(small, 28);
  assert.ok(large >= 8 && large < small);
});
