export type Outcome = 'passed' | 'failed' | 'flaky' | 'skipped';
export type SourceKind = 'blob' | 'json' | 'html';

export interface Counts { passed: number; failed: number; flaky: number; skipped: number }

export interface RunSummary {
  id: string;
  name: string;
  startedAt: number;
  durationMs: number;
  source: SourceKind;
  files: string[];
  branch: string | null;
  commit: string | null;
  playwrightVersion: string | null;
  isSample: boolean;
  warnings: string[];
  globalErrors: string[];
  counts: Counts;
  causes: number;
}

export interface TestSummary {
  id: number;
  file: string;
  line: number;
  title: string;
  path: string[];
  project: string;
  outcome: Outcome;
  durationMs: number;
  attempts: number;
  fingerprint: string | null;
}

export interface HistoryPoint { runId: string; runName: string; startedAt: number; count: number }

export interface Cause {
  fingerprint: string;
  headline: string;
  kind: string;
  message: string;
  testIds: number[];
  failed: number;
  flaky: number;
  /** Runs up to and including this one, oldest first. */
  history: HistoryPoint[];
  isNew: boolean;
}

export interface RunDetail { run: RunSummary; tests: TestSummary[]; causes: Cause[] }

export interface Attachment { id: number; name: string; contentType: string; size: number; missing: boolean }

export interface Attempt {
  retry: number;
  status: string;
  durationMs: number;
  startedAt: number;
  errors: { message: string; snippet: string | null }[];
  stdout: string;
  stderr: string;
  attachments: Attachment[];
}

export interface TestDetail {
  test: TestSummary;
  run: RunSummary;
  attempts: Attempt[];
  headline: string | null;
  kind: string | null;
  history: { runId: string; runName: string; startedAt: number; testId: number; outcome: Outcome }[];
}

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'off';
export interface Check { id: string; group: string; label: string; status: CheckStatus; detail: string; fix?: string }

export interface ImportResult { runs: { id: string; name: string }[] }
