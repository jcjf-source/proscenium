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
  /** The test this run is a local rerun of. */
  rerunOf: number | null;
  warnings: string[];
  globalErrors: string[];
  counts: Counts;
  causes: number;
  /** The pipelines on the Pipelines page that this came from. */
  links: string[];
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

export interface RunDetail {
  run: RunSummary; tests: TestSummary[]; causes: Cause[];
  /** Most serious first. Empty when nothing in the run looks like an investment platform. */
  areas: AffectedArea[];
  notes: (FigureNote & { testIds: number[] })[];
}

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
  rules: TestRules;
}

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'off';
export interface Check { id: string; group: string; label: string; status: CheckStatus; detail: string; fix?: string }

export interface ImportResult { runs: { id: string; name: string }[] }

export interface PipelineSource {
  id: string; url: string; origin: 'env' | 'app'; error: string | null;
  kind: 'project' | 'pipeline' | 'build' | 'repo' | 'pull' | null;
  /** What it's called unless someone names it. */
  label: string;
  /** The name to show: the user's own, or the label. */
  name: string;
}
/** One thing a pasted link turned out to be. */
export interface PipelineFound {
  url: string; name: string; kind: PipelineSource['kind']; error: string | null; known: boolean;
  /** For a project or repository, the pipelines in it. */
  pipelines: { url: string; name: string; folder: string | null; lastRun: number | null; known: boolean }[] | null;
}
export interface BuildStatus {
  id: number; number: string; pipeline: string; branch: string | null; result: string; finishedAt: number | null; url: string;
  /** Whether it seems to hold a test report. Null when that isn't known. */
  report: boolean | null; size: number | null; isNew: boolean;
  run: { id: string; counts: Counts } | null;
  /** Totals the pipeline published to Azure DevOps, known without importing anything. */
  tests: Counts | null;
}
export interface PipelineStatus extends PipelineSource {
  /** It's failing when fewer than this percentage of its tests pass. */
  passMark: number;
  /** Whether that's its own, rather than the usual one. */
  ownMark: boolean;
  /** False until Azure DevOps has answered for this one. */
  checked: boolean; problem: string | null; newCount: number;
  /** Newest first. */
  builds: BuildStatus[];
  /** The newest results imported from it. */
  lastRun: { id: string; name: string; startedAt: number; counts: Counts } | null;
}
export interface PipelineOverview { checking: boolean; checkedAt: number | null; newCount: number; passMark: number; pipelines: PipelineStatus[] }

export type TileType = 'overall' | 'health' | 'rates' | 'pipelines' | 'failing' | 'trend' | 'flaky' | 'runs' | 'cron' | 'services' | 'areas' | 'coming';
export interface Tile {
  id: string; type: TileType;
  /** Columns out of 6. */
  width: 2 | 3 | 4 | 6;
  title: string | null;
  /** The pipelines it covers, or all of them when empty. */
  pipelines: string[];
  days: 7 | 14 | 30 | 90;
  /** The cron dashboard it shows. */
  cron: string | null;
  /** For pass rates: whether to leave out pipelines that meet their pass mark, what comes first, and how many builds to go back. */
  below: boolean; order: 'lowest' | 'newest' | 'name'; builds: 10 | 20 | 30;
  /** For cron jobs: how far back, and whether to leave out healthy ones. */
  range: CronRange; problems: boolean;
}
export interface FoundTest { id: number; title: string; file: string; project: string; outcome: Outcome; run: string }
export interface FailingView {
  runs: { id: string; name: string; startedAt: number }[];
  items: { fingerprint: string; headline: string; tests: number; /** Runs in a row it has failed in, up to this one. */ streak: number; isNew: boolean; /** Whether there were earlier runs of its pipelines to compare with. */ compared: boolean; where: { runId: string; name: string; tests: number; testId: number; title: string }[] }[];
}
export interface FlakyView { runs: number; tests: { testId: number; title: string; file: string; project: string; runs: number; flaky: number; failed: number }[] }
export interface AreaTotal { id: string; name: string; failed: number; flaky: number; where: { runId: string; name: string }[] }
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
/** Limits what's shown to things with these Datadog tags. */
export interface TagChoice { env: string | null; services: string[] }
export interface CronDashboard extends TagChoice { id: string; name: string; sources: CronSource[] }
export interface DatadogTags { envs: string[]; services: { name: string; /** Where it's been seen. Empty when that isn't known. */ envs: string[] }[]; problems: string[] }
/** What Datadog recorded going wrong in a service, beside the same length of time just before. Null when that couldn't be checked. */
export interface ServiceTrouble {
  name: string;
  logs: number | null; logsBefore: number | null;
  /** Failed operations in the traces Datadog kept. */
  traces: number | null; tracesBefore: number | null;
  /** Errors in each part of the time, oldest first. */
  cells: number[];
  change: 'new' | 'up' | 'same' | 'down' | null;
  monitors: { id: number; name: string; alert: boolean; url: string }[];
}
export interface Hunt {
  from: number; to: number; problems: string[];
  /** Worst first. */
  services: ServiceTrouble[];
  /** Chosen services with nothing against them. */
  quiet: string[];
  /** Chosen services Datadog hasn't heard from lately, so silence says nothing. */
  unseen: string[];
}
export interface TroubleDetail {
  problems: string[];
  messages: { text: string; count: number; last: number; from: 'logs' | 'traces' }[];
  /** How many of the newest errors were read to find the messages. */
  read: { logs: number; traces: number };
  operations: { name: string; count: number }[];
  logsUrl: string; tracesUrl: string;
}
export type HuntRange = '1h' | '24h' | '7d';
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

export type FigureKind = 'money' | 'percent' | 'days' | 'age';
/** Dates are inclusive, as YYYY-MM-DD. An open end means the rule sets no date, not that the date is unknown. */
export interface Period { value: number; text: string; from: string | null; to: string | null }
export interface Figure {
  name: string;
  kind: FigureKind;
  /** Oldest first. A date outside every period is one the figure isn't known for. */
  periods: Period[];
  /** Values that were announced and then dropped, so tests may have been written for them. */
  dropped?: { value: number; text: string; note: string }[];
}
export interface Rule {
  id: string;
  title: string;
  text: string;
  figures: Figure[];
  source: { name: string; url: string } | null;
  /** When the rule was last compared with its source. Null for your own rules. */
  checked: string | null;
  own: boolean;
}
export interface RuleChange { on: string; label: string; text: string; area: string; planned: boolean }
export interface RuleArea { id: string; name: string; why: string; rules: Rule[] }
export interface OwnRules { path: string | null; exists: boolean; count: number; problems: string[] }
export interface Rulebook { areas: RuleArea[]; changes: RuleChange[]; checked: string; own: OwnRules }

/** What an expected value in a failing test turns out to be. */
export interface FigureNote {
  kind: 'test-old' | 'test-early' | 'test-dropped' | 'app-old' | 'app-differs';
  title: string;
  text: string;
  areaId: string;
  ruleId: string;
}
/** An area of the rules that failing tests in a run touch. */
export interface AffectedArea { id: string; name: string; why: string; testIds: number[]; failed: number; flaky: number; /** Every test in the run that names this area. */ total: number; rules: string[] }
export interface TestRules { areas: { id: string; name: string; rules: Rule[]; more: number }[]; notes: FigureNote[]; date: string }

export type { ApiCall } from '../server/traffic.ts';
export type { ApiOperation } from '../server/apidocs.ts';
import type { ApiCall } from '../server/traffic.ts';
import type { ApiOperation } from '../server/apidocs.ts';
/** An API document the user added, with the endpoints found in it. It describes one system, which may not be the one most tests are for. */
export interface ApiDoc { id: string; name: string; /** Where that system runs. Only calls to these are matched to the document. */ hosts: string[]; title: string | null; pages: number; addedAt: number; warnings: string[]; operations: ApiOperation[] }
export interface TestCall extends ApiCall {
  /** Likely to be behind the failure. */
  suspect: boolean;
  doc: { id: string; name: string; /** Null when the call went to this system but the document doesn't describe it. */ operation: ApiOperation | null; /** What the document says about the status this call returned. */ says: string | null } | null;
}
/** The API calls one attempt made. From the trace, or failing that from an address in the error. */
export interface TestApi { from: 'trace' | 'error' | 'none'; calls: TestCall[]; truncated: boolean; problem: string | null }

/** A login from .env for a system the user tests. Says what is set, never the values. */
export interface ApiLogin { id: string; name: string; host: string | null; cert: boolean; username: boolean; problem: string | null }

export interface RerunResult {
  runId: string; testId: number | null; environment: string; at: number; outcome: Outcome; headline: string | null;
  /** Whether it failed the same way as before. Null unless it failed. */
  same: boolean | null;
  /** Another test, such as a sign-in step, that failed first. */
  blockedBy: string | null;
  warnings: string[];
}
export interface SettingsView {
  path: string; exists: boolean;
  /** Changes whenever the file does. */
  version: string;
  /** Whether the file is different from what Proscenium is using. */
  changed: boolean;
  /** What has to finish before the settings are used. */
  waiting: string | null;
  /** Whether a saved setting needs Proscenium to be restarted. */
  restart: boolean;
  /** Settings that have a value. It's null when it's private. */
  values: Record<string, string | null>;
  /** Settings this computer sets itself, which win over the file. */
  outside: string[];
  /** Names of other things in the file. */
  others: string[];
}
/** A piece of an address, and where in the code it came from. */
export interface AddressPart {
  text: string;
  /** `setting` is from a JSON or YAML file, `config` is Playwright's own answer. `unknown` pieces can't be known without running the test. */
  kind: 'text' | 'variable' | 'setting' | 'config' | 'unknown' | 'hidden';
  name: string | null; file: string | null; line: number | null;
}
export interface Address {
  kind: 'base' | 'page' | 'call'; method: string | null;
  text: string; parts: AddressPart[]; /** Whether every piece is known. */ whole: boolean; host: string | null;
  file: string | null; line: number | null;
  /** The functions between the test and here. */
  via: string[];
  /** It depends on something that isn't known. */
  sometimes: boolean;
}
export interface TestAddresses {
  /** Why there's nothing to show, if so. */
  problem: string | null;
  environment: string | null;
  /** Whether Playwright was asked. If not, this is only what the code shows. */
  asked: boolean;
  base: Address | null; opens: Address[]; notes: string[];
  /** Where the test went when it failed, and whether that fits. Null when it can't be compared. */
  used: string[]; verdict: 'same' | 'different' | null;
}
export interface AddressBook {
  folder: string | null; setup: string | null;
  environments: { name: string; variant: string | null; problem: string | null; projects: { name: string; base: Address | null }[]; others: { address: Address; tests: number }[]; notes: string[] }[];
  /** Found, but not allowed for reruns, so not looked into. */
  waiting: string[];
  tests: number;
}
export type FindingKind = 'only' | 'unawaited' | 'unchecked' | 'flaky' | 'wait' | 'selector' | 'skipped' | 'unseen' | 'duplicate' | 'unused';
export interface Finding { /** What was found there, in the code's own words or ours. */ text: string; code: boolean; file: string; line: number; /** The tests it affects, by their place in the list. */ tests: number[] }
export interface SuiteTest {
  title: string; path: string[]; file: string; line: number;
  state: 'runs' | 'skipped' | 'sometimes';
  /** Its most recent result in the imported runs. */
  last: { testId: number; outcome: Outcome; at: number } | null;
  /** How many of the imported runs it was flaky in. */
  flaky: number;
}
export interface EndpointCoverage { method: string; path: string; title: string; page: number; tests: number[]; /** Tests that would call it, but are skipped. */ skipped: number[]; /** How many recorded tests called it, in traces from imported runs. */ recorded: number }
export interface DocCoverage { id: string; name: string; endpoints: EndpointCoverage[]; /** Calls that fit this document but go to an address it doesn't list. */ elsewhere: { host: string; calls: number }[] }
export interface SuiteCall { method: string | null; text: string; tests: number[] }
export type SuiteScan = { status: 'setup'; message: string } | { status: 'scanning'; /** While Playwright is being asked, there's no telling how long it'll take. */ asking: boolean; done: number; total: number; /** When it started. */ since: number } | {
  status: 'done'; folder: string; at: number;
  /** Whether Playwright listed the tests. If not, why, and they come from reading the code. */
  listed: boolean; problem: string | null;
  config: string; configs: string[]; environment: string | null; environments: { id: string; name: string }[]; files: number; tests: SuiteTest[];
  findings: Record<FindingKind, Finding[]>;
  docs: DocCoverage[];
  /** Calls that aren't in any document, and how many calls have an address that can't be known. */
  others: SuiteCall[]; unclear: number;
  /** The imported runs it's compared with. */
  runs: number; since: number | null;
  /** Tests in the latest run that weren't found in the code. */
  unknown: number;
  /** How many recorded traces were read. */
  traces: number; notes: string[];
};
export interface RerunOption {
  id: string; name: string;
  /** What tells it apart from other ways to run on the same environment, such as the type of user. */
  variant: string | null;
  hosts: string[];
  /** Variables the pipeline sets for it. A null value is private. */
  uses: { name: string; value: string | null }[];
  /** Variables the pipeline sets whose values can't be known here. */
  missing: string[];
  /** The Playwright project it runs, when that's what chooses the environment. */
  project: string | null;
}
export type RerunView = { status: 'off' } | {
  status: 'ok'; folder: string | null;
  /** What's missing from .env, if anything. */
  setup: string | null;
  /** Addresses the test used when it failed. */
  failedAt: string[];
  environments: RerunOption[];
  /** Environments worked out from the pipeline and the tests' folder, whether or not reruns may use them. */
  found: { environments: { name: string; allowed: boolean; live: boolean }[]; failedIn: string | null; source: 'build' | 'pipeline' | 'config' | 'playwright' | 'you' } | null;
  /** What was found out when it wasn't enough, for asking the user about the rest. */
  hints: { names: string[]; variables: string[]; problem: string | null };
  /** Whether it's still working out where the test failed. */
  looking: boolean;
  /** The one the test failed in. */
  chosen: string | null;
  /** Variables the Playwright config reads. */
  reads: string[];
  code: { branch: string | null; revision: string; changed: boolean; /** The version that failed, when it's a different one. */ failedOn: string | null } | null;
  running: { testId: number; environment: string; startedAt: number; lines: string[] } | null;
  problem: { message: string; output: string } | null;
  results: RerunResult[];
};
