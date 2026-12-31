import type { Db } from './db.ts';
import { affected, isPlatform, rulesFor, type Book, type TestText } from './domain.ts';
import type { Attempt, Cause, Counts, Outcome, RunDetail, RunSummary, TestDetail, TestSummary } from '../shared/types.ts';

type Row = Record<string, any>;
const HISTORY = 12;

function toRun(r: Row): RunSummary {
  return {
    id: r.id, name: r.name, startedAt: r.started_at, durationMs: r.duration_ms, source: r.source, files: JSON.parse(r.files), branch: r.branch, commit: r.commit_sha,
    playwrightVersion: r.pw_version, isSample: !!r.is_sample, warnings: JSON.parse(r.warnings), globalErrors: JSON.parse(r.global_errors),
    counts: { passed: r.passed ?? 0, failed: r.failed ?? 0, flaky: r.flaky ?? 0, skipped: r.skipped ?? 0 } satisfies Counts, causes: r.causes ?? 0, sourceUrl: r.source_url ?? null, rerunOf: r.rerun_of ?? null, links: r.links ? String(r.links).split(',') : [],
  };
}
const toTest = (t: Row): TestSummary => ({
  id: t.id, file: t.file, line: t.line, title: t.title, path: JSON.parse(t.path), project: t.project, outcome: t.outcome, durationMs: t.duration_ms, attempts: t.attempts, fingerprint: t.fingerprint,
});

const toText = (t: Row): TestText => ({ file: t.file, path: JSON.parse(t.path), title: t.title, message: t.message });

const RUNS = `SELECT r.*, c.*, (SELECT group_concat(link) FROM run_links l WHERE l.run_id = r.id) links FROM runs r LEFT JOIN (
  SELECT run_id, SUM(outcome='passed') passed, SUM(outcome='failed') failed, SUM(outcome='flaky') flaky, SUM(outcome='skipped') skipped, COUNT(DISTINCT fingerprint) causes FROM tests GROUP BY run_id
) c ON c.run_id = r.id`;

export const listRuns = (db: Db): RunSummary[] => db.prepare(`${RUNS} WHERE r.rerun_of IS NULL ORDER BY r.started_at DESC, r.imported_at DESC`).all().map(toRun);

export function getRun(db: Db, id: string, book: Book): RunDetail | null {
  const row = db.prepare(`${RUNS} WHERE r.id = ?`).get(id) as Row | undefined;
  if (!row) return null;
  const run = toRun(row);
  const rows = db.prepare('SELECT * FROM tests WHERE run_id = ? ORDER BY file, line, project, id').all(id) as Row[];

  // Sample runs are only ever compared with other samples.
  const window = (db.prepare('SELECT id, name, started_at FROM runs WHERE is_sample = ? AND ((started_at < ? AND rerun_of IS NULL) OR id = ?) ORDER BY started_at DESC LIMIT ?').all(run.isSample ? 1 : 0, run.startedAt, id, HISTORY) as Row[]).reverse();
  const count = db.prepare('SELECT COUNT(*) n FROM tests WHERE run_id = ? AND fingerprint = ?');
  const groups = new Map<string, Row[]>();
  for (const t of rows) if (t.fingerprint) groups.set(t.fingerprint, [...(groups.get(t.fingerprint) ?? []), t]);

  const causes: Cause[] = [...groups].map(([fingerprint, tests]) => {
    const history = window.map(w => ({ runId: w.id as string, runName: w.name as string, startedAt: w.started_at as number, count: (count.get(w.id, fingerprint) as Row).n as number }));
    return {
      fingerprint,
      // Value assertions on one line can fail with different numbers.
      headline: new Set(tests.map(t => t.headline)).size > 1 ? `${tests[0].headline}, and similar` : tests[0].headline,
       kind: tests[0].kind, message: tests[0].message, testIds: tests.map(t => t.id as number),
      failed: tests.filter(t => t.outcome === 'failed').length, flaky: tests.filter(t => t.outcome === 'flaky').length,
      history, isNew: history.length > 1 && history.slice(0, -1).every(h => h.count === 0),
    };
  }).sort((a, b) => b.failed - a.failed || b.flaky - a.flaky || a.headline.localeCompare(b.headline));
  return { run, tests: rows.map(toTest), causes, ...affected(book, rows.map(t => ({ ...toText(t), id: t.id as number, outcome: t.outcome as string })), run.startedAt) };
}

export function getTest(db: Db, id: number, book: Book): TestDetail | null {
  const row = db.prepare('SELECT * FROM tests WHERE id = ?').get(id) as Row | undefined;
  if (!row) return null;
  const run = toRun(db.prepare(`${RUNS} WHERE r.id = ?`).get(row.run_id) as Row);
  const files = db.prepare('SELECT * FROM attachments WHERE attempt_id = ? ORDER BY id');
  const attempts = (db.prepare('SELECT * FROM attempts WHERE test_id = ? ORDER BY retry, id').all(id) as Row[]).map((a): Attempt => ({
    retry: a.retry, status: a.status, durationMs: a.duration_ms, startedAt: a.started_at, errors: JSON.parse(a.errors), stdout: a.stdout, stderr: a.stderr,
    attachments: (files.all(a.id) as Row[]).map(f => ({ id: f.id, name: f.name, contentType: f.content_type, size: f.size, missing: !f.sha })),
  }));
  const history = (db.prepare(`SELECT t.id, t.outcome, r.id run_id, r.name, r.started_at FROM tests t JOIN runs r ON r.id = t.run_id
    WHERE t.key = ? AND r.is_sample = ? AND r.rerun_of IS NULL GROUP BY r.id ORDER BY r.started_at DESC LIMIT 20`).all(row.key, run.isSample ? 1 : 0) as Row[]).reverse()
    .map(h => ({ runId: h.run_id as string, runName: h.name as string, startedAt: h.started_at as number, testId: h.id as number, outcome: h.outcome as Outcome }));
  const others = db.prepare('SELECT file, path, title, message FROM tests WHERE run_id = ?').all(row.run_id) as Row[];
  const rules = rulesFor(book, { ...toText(row), outcome: row.outcome }, isPlatform(book, others.map(toText)), run.startedAt);
  return { test: toTest(row), run, attempts, headline: row.headline, kind: row.kind, history, rules };
}

/** What's needed to find a test in the repository: its run, and the last earlier run it passed in. */
export function getTestOrigin(db: Db, id: number) {
  const t = db.prepare('SELECT t.*, r.name run_name, r.started_at, r.branch, r.commit_sha, r.is_sample FROM tests t JOIN runs r ON r.id = t.run_id WHERE t.id = ?').get(id) as Row | undefined;
  if (!t) return null;
  const ref = (r: Row, runId: string) => ({ id: runId, name: r.run_name as string, startedAt: r.started_at as number, branch: r.branch as string | null, commit: r.commit_sha as string | null });
  const pass = t.outcome === 'passed' ? undefined : db.prepare(`SELECT r.id rid, r.name run_name, r.started_at, r.branch, r.commit_sha FROM tests t JOIN runs r ON r.id = t.run_id
    WHERE t.key = ? AND t.outcome = 'passed' AND r.is_sample = ? AND r.rerun_of IS NULL AND r.started_at < ? ORDER BY r.started_at DESC LIMIT 1`).get(t.key, t.is_sample, t.started_at) as Row | undefined;
  return { test: { file: t.file as string, line: t.line as number, title: t.title as string }, run: ref(t, t.run_id), lastPass: pass ? ref(pass, pass.rid) : null, isSample: !!t.is_sample };
}
