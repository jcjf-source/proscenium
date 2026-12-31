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
  /** The build this came from, when it was downloaded from Azure DevOps. */
  sourceUrl: string | null;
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

export interface PipelineSource { id: string; url: string; label: string; origin: 'env' | 'app'; error: string | null }
/** Builds with test reports that haven't been imported, and finished since the Pipelines page last listed them. */
export interface PipelineNews { count: number; latest: number | null; problem: string | null }
export interface PipelineArtifact { name: string; size: number | null; wanted: boolean; tooBig: boolean }
export interface PipelineBuild {
  id: number;
  number: string;
  pipeline: string;
  branch: string | null;
  commit: string | null;
  result: string;
  finishedAt: number | null;
  /** Finished since this link's builds were last listed. */
  isNew: boolean;
  url: string;
  artifacts: PipelineArtifact[];
  /** Judged from artifact names, before anything is downloaded. */
  hasReport: boolean;
  runId: string | null;
}
export interface DownloadFile { name: string; received: number; total: number | null; /** False while the total is only what Azure DevOps lists. */ exact: boolean; state: 'waiting' | 'active' | 'retrying' | 'done' }
/** A build being imported. Only 'waiting', 'finding' and 'downloading' can be cancelled. */
export interface Download {
  id: string; source: string; build: number; title: string;
  state: 'waiting' | 'finding' | 'downloading' | 'reading' | 'done' | 'failed';
  files: DownloadFile[]; bytesPerSecond: number | null; secondsLeft: number | null;
  error: string | null; runId: string | null;
}

export interface RepoCommit { sha: string; author: string; date: number; subject: string; url: string | null }
export type TestSource =
  | { status: 'off' }
  | { status: 'missing' | 'error'; message: string }
  | {
    status: 'ok'; path: string; url: string | null; revision: string; basis: 'commit' | 'date' | 'latest'; line: number; code: string[]; commits: RepoCommit[];
    since: { runId: string; runName: string; file: RepoCommit[]; total: number; exact: boolean } | null;
  };

export type CronSource =
  | { type: 'kubernetes'; filter: string }
  | { type: 'monitors'; query: string }
  | { type: 'logs'; name: string; success: string; failure: string; everyMinutes: number | null };
export interface CronDashboard { id: string; name: string; sources: CronSource[] }
export type CronStatus = 'ok' | 'failed' | 'late' | 'running' | 'suspended' | 'unknown';
export type CronCell = 'ok' | 'failed' | 'mixed' | 'unknown' | 'none';
export interface CronJob {
  key: string;
  name: string;
  group: string;
  status: CronStatus;
  reason: string;
  lastRun: number | null;
  lastSuccess: number | null;
  /** Oldest first, covering the whole range. Null when the source has no history. */
  history: CronCell[] | null;
  url: string | null;
}
export interface CronView { dashboard: CronDashboard; range: CronRange; from: number; to: number; jobs: CronJob[]; problems: string[] }
export type CronRange = '24h' | '7d';

export interface UpdateStatus {
  current: string; enabled: boolean;
  /** False when running from the source code, which can't replace itself. */
  canInstall: boolean;
  /** Set only when it's newer than this version. */
  latest: { version: string; notes: string; page: string; size: number | null } | null;
  checkedAt: number | null; problem: string | null;
  state: 'idle' | 'downloading' | 'unpacking' | 'restarting'; received: number; error: string | null;
}
