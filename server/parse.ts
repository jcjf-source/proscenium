import { ImportError } from './archive.ts';
import type { Outcome } from '../shared/types.ts';

/** What every report format is reduced to before it is stored. */
export interface ParsedAttachment { name: string; contentType: string; path?: string; body?: Buffer }
export interface ParsedAttempt {
  retry: number; status: string; durationMs: number; startedAt: number;
  errors: { message: string; snippet: string | null; where: string | null }[];
  stdout: string; stderr: string; attachments: ParsedAttachment[];
}
export interface ParsedTest {
  file: string; line: number; title: string; path: string[]; project: string; outcome: Outcome; attempts: ParsedAttempt[];
}
export interface ParsedReport {
  startedAt: number; durationMs: number; version: string | null; branch: string | null; commit: string | null;
  globalErrors: string[]; tests: ParsedTest[];
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const outcomes: Record<string, Outcome> = { expected: 'passed', unexpected: 'failed', flaky: 'flaky', skipped: 'skipped' };
const slash = (s: string) => s.replace(/\\/g, '/');
const time = (v: unknown) => (typeof v === 'number' ? v : Date.parse(String(v)) || 0);

const MAX_OUTPUT = 64 * 1024;
const output = (chunks: any[] | undefined) => {
  const text = (chunks ?? []).map(c => (typeof c === 'string' ? c : c?.text ?? (c?.buffer ? Buffer.from(c.buffer, 'base64').toString('utf8') : ''))).join('');
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n… output cut at 64 KB` : text;
};

function git(metadata: any) {
  const info = metadata?.gitCommit ?? {};
  return {
    branch: info.branch ?? metadata?.ci?.branch ?? null,
    commit: info.hash ?? info.shortHash ?? metadata?.ci?.commitHash ?? null,
  };
}

export function looksLikeJsonReport(value: any): boolean {
  return !!value && Array.isArray(value.suites) && !!value.config && !!value.stats;
}

export function parseJsonReport(report: any): ParsedReport {
  if (!looksLikeJsonReport(report)) throw new ImportError('This JSON file isn’t a Playwright JSON report.');
  const tests: ParsedTest[] = [];
  const visit = (suite: any, path: string[], depth: number) => {
    const here = depth === 0 ? path : [...path, suite.title];
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        tests.push({
          file: slash(spec.file ?? suite.file ?? ''), line: spec.line ?? 0, title: spec.title, path: here.filter(Boolean),
          project: test.projectName ?? '', outcome: outcomes[test.status] ?? 'failed',
          attempts: (test.results ?? []).map((r: any, i: number): ParsedAttempt => {
            const errors = r.errors?.length ? r.errors : r.error ? [r.error] : [];
            return {
              retry: r.retry ?? i, status: r.status ?? 'unknown', durationMs: r.duration ?? 0, startedAt: time(r.startTime),
              errors: errors.map((e: any, n: number) => ({
                message: e.message ?? e.value ?? 'Unknown error',
                snippet: e.snippet ?? (n === 0 ? r.error?.snippet : null) ?? null,
                where: e.location ? `${slash(e.location.file).split('/').pop()}:${e.location.line}` : null,
              })),
              stdout: output(r.stdout), stderr: output(r.stderr),
              attachments: (r.attachments ?? []).map((a: any) => ({
                name: a.name, contentType: a.contentType ?? 'application/octet-stream', path: a.path, body: a.body ? Buffer.from(a.body, 'base64') : undefined,
              })),
            };
          }),
        });
      }
    }
    for (const child of suite.suites ?? []) visit(child, here, depth + 1);
  };
  for (const suite of report.suites) visit(suite, [], 0);
  return {
    startedAt: time(report.stats.startTime), durationMs: report.stats.duration ?? 0, version: report.config.version ?? null,
    ...git(report.config.metadata), globalErrors: (report.errors ?? []).map((e: any) => e.message ?? String(e.value ?? 'Unknown error')), tests,
  };
}

/** Finds the base64 zip that Playwright's HTML reporter embeds in index.html. */
export function embeddedHtmlData(html: string): Buffer | null {
  const marker = 'data:application/zip;base64,';
  const id = html.lastIndexOf('playwrightReportBase64');
  if (id === -1) return null;
  const start = html.indexOf(marker, id);
  if (start === -1) return null;
  const from = start + marker.length;
  const length = html.slice(from).search(/[^A-Za-z0-9+/=]/);
  return Buffer.from(length === -1 ? html.slice(from) : html.slice(from, from + length), 'base64');
}

/** `files` are the per-spec JSON documents, which hold more detail than report.json. */
export function parseHtmlReport(report: any, files: any[]): ParsedReport {
  const tests: ParsedTest[] = [];
  for (const file of files) {
    for (const test of file.tests ?? []) {
      tests.push({
        file: slash(test.location?.file ?? file.fileName ?? ''), line: test.location?.line ?? 0, title: test.title, path: test.path ?? [],
        project: test.projectName ?? '', outcome: outcomes[test.outcome] ?? 'failed',
        attempts: (test.results ?? []).map((r: any, i: number): ParsedAttempt => ({
          retry: r.retry ?? i, status: r.status ?? 'unknown', durationMs: r.duration ?? 0, startedAt: time(r.startTime),
          errors: (r.errors ?? []).map((e: any) => {
            const message = typeof e === 'string' ? e : e.message ?? 'Unknown error';
            const at = message.match(/([\w.-]+\.[cm]?[jt]sx?):(\d+):\d+/);
            return { message, snippet: typeof e === 'string' ? null : e.codeframe ?? null, where: at ? `${at[1]}:${at[2]}` : null };
          }),
          stdout: '', stderr: '',
          attachments: (r.attachments ?? []).map((a: any) => ({
            name: a.name, contentType: a.contentType ?? 'application/octet-stream', path: a.path, body: a.body !== undefined && !a.path ? Buffer.from(String(a.body)) : undefined,
          })),
        })),
      });
    }
  }
  return {
    startedAt: time(report.startTime), durationMs: report.duration ?? 0, version: null, ...git(report.metadata),
    globalErrors: (report.errors ?? []).map(String), tests,
  };
}

export function combine(reports: ParsedReport[]): ParsedReport {
  if (reports.length === 1) return reports[0];
  const start = Math.min(...reports.map(r => r.startedAt));
  return {
    startedAt: start,
    durationMs: Math.max(...reports.map(r => r.startedAt + r.durationMs)) - start,
    version: reports.find(r => r.version)?.version ?? null,
    branch: reports.find(r => r.branch)?.branch ?? null,
    commit: reports.find(r => r.commit)?.commit ?? null,
    globalErrors: reports.flatMap(r => r.globalErrors),
    tests: reports.flatMap(r => r.tests),
  };
}
