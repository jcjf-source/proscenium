import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { Archive, ImportError, NoReportError, sniff, type Entry } from './archive.ts';
import type { Db } from './db.ts';
import { combine, embeddedHtmlData, looksLikeJsonReport, parseHtmlReport, parseJsonReport, type ParsedAttachment, type ParsedReport } from './parse.ts';
import { coreMessage, diagnose, redact } from './text.ts';
import type { SourceKind } from '../shared/types.ts';

export interface StagedFile { path: string; name: string }
export interface ImportOptions {
  name?: string; branch?: string; commit?: string; isSample?: boolean; startedAt?: number; externalId?: string; sourceUrl?: string; /** Which pipeline made it, however it was linked to. */ pipeline?: string; warnings?: string[];
  /** Ignore files with no report in them, as long as another file has one. */
  skipEmpty?: boolean;
  /** The test this is a local rerun of. Kept apart from other runs. */
  rerunOf?: number;
  /** Where a JSON report's attachments are, for one made on this computer. */
  folder?: string;
}

/** Copies an attachment to `to`, or returns false when the report doesn't include the file. */
type Fetch = (path: string, to: string) => Promise<boolean>;
interface Found { kind: SourceKind; label: string; report?: ParsedReport; blobPath?: string; fetch: Fetch }

const none: Fetch = async () => false;
const MAX_DEPTH = 4;
const MAX_JSON = 512 * 1024 * 1024;

const parseJson = (text: string, label: string) => {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new ImportError(`${label} isn’t valid JSON. It may have been cut off.`); }
};

async function readHtml(html: string, label: string, work: string): Promise<ParsedReport | null> {
  const data = embeddedHtmlData(html);
  if (!data) return null;
  const path = join(work, `${randomUUID()}.zip`);
  await writeFile(path, data);
  const zip = await Archive.open(path, label);
  try {
    const docs = await Promise.all(zip.entries.map(async e => ({ name: e.fileName, value: parseJson((await zip.read(e, MAX_JSON)).toString('utf8'), label) })));
    const report = docs.find(d => d.name === 'report.json')?.value;
    if (!report) throw new ImportError(`${label} doesn’t contain any test data.`);
    return parseHtmlReport(report, docs.filter(d => d.name !== 'report.json').map(d => d.value));
  } finally { zip.close(); }
}

/** Finds the zip entry that best matches a path recorded on another machine. */
function matchEntry(byPath: Map<string, Entry>, path: string): Entry | undefined {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  // At least two segments, or one if that's all there is: "trace.zip" alone would match the wrong test.
  for (let i = 0; i <= Math.max(0, parts.length - 2); i++) {
    const hit = byPath.get(parts.slice(i).join('/'));
    if (hit) return hit;
  }
  return undefined;
}

/** Looks inside a file, following nested zips, and returns every report in it. */
async function discover(file: StagedFile, work: string, open: Archive[], depth = 0): Promise<Found[]> {
  const type = await sniff(file.path);
  if (type === 'json') {
    if ((await stat(file.path)).size > MAX_JSON) throw new ImportError(`${file.name} is over 512 MB. Export a blob report instead.`);
    return [{ kind: 'json', label: file.name, report: parseJsonReport(parseJson(await readFile(file.path, 'utf8'), file.name)), fetch: none }];
  }
  if (type === 'html') {
    const report = await readHtml(await readFile(file.path, 'utf8'), file.name, work);
    if (!report) throw new ImportError(`${file.name} isn’t a Playwright HTML report.`);
    return [{ kind: 'html', label: file.name, report, fetch: none }];
  }
  if (type === 'unknown') throw new NoReportError(`${file.name} isn’t a zip, HTML or JSON file.`);

  const zip = await Archive.open(file.path, file.name);
  open.push(zip);
  if (zip.entries.some(e => /^[^/]+\.jsonl$/.test(e.fileName))) return [{ kind: 'blob', label: file.name, blobPath: file.path, fetch: none }];
  if (zip.entries.some(e => /^[^/]*\.?trace$/.test(e.fileName))) {
    if (depth > 0) return [];
    throw new NoReportError(`${file.name} is a single trace, not a report. Import the report it came from.`);
  }

  const found: Found[] = [];
  const byPath = new Map<string, Entry>();
  for (const e of zip.entries) {
    // Index every trailing sub-path so files can be found whatever folder the artifact added.
    const parts = e.fileName.split('/');
    for (let i = 0; i < parts.length; i++) if (!byPath.has(parts.slice(i).join('/'))) byPath.set(parts.slice(i).join('/'), e);
  }
  const extract = async (entry: Entry | undefined, to: string) => { if (!entry) return false; await zip.extract(entry, to); return true; };

  const htmlRoots: string[] = [];
  for (const e of zip.entries.filter(e => /(^|\/)index\.html$/i.test(e.fileName) && !/(^|\/)trace\/index\.html$/i.test(e.fileName))) {
    const report = await readHtml((await zip.read(e, MAX_JSON)).toString('utf8'), `${file.name}/${e.fileName}`, work);
    if (!report) continue;
    const base = posix.dirname(e.fileName) === '.' ? '' : `${posix.dirname(e.fileName)}/`;
    htmlRoots.push(`${base}data/`, `${base}trace/`);
    found.push({ kind: 'html', label: `${file.name}/${e.fileName}`, report, fetch: (path, to) => extract(zip.entries.find(x => x.fileName === base + path.replace(/\\/g, '/')), to) });
  }
  const inHtml = (name: string) => htmlRoots.some(r => name.startsWith(r));
  for (const e of zip.entries.filter(e => /\.json$/i.test(e.fileName) && !inHtml(e.fileName) && e.uncompressedSize <= MAX_JSON)) {
    const head = await zip.head(e, 4096);
    if (!/"(config|suites)"\s*:/.test(head)) continue;
    let value: unknown;
    try { value = JSON.parse((await zip.read(e, MAX_JSON)).toString('utf8')); } catch { continue; }
    if (looksLikeJsonReport(value)) found.push({ kind: 'json', label: `${file.name}/${e.fileName}`, report: parseJsonReport(value), fetch: (path, to) => extract(matchEntry(byPath, path), to) });
  }
  if (depth < MAX_DEPTH) {
    for (const e of zip.entries.filter(e => /\.zip$/i.test(e.fileName) && !inHtml(e.fileName) && !/(^|\/)trace\.zip$/i.test(e.fileName))) {
      const path = join(work, `${randomUUID()}.zip`);
      await zip.extract(e, path);
      found.push(...await discover({ path, name: `${file.name}/${e.fileName}` }, work, open, depth + 1));
    }
  }
  if (!found.length && depth === 0) {
    throw new NoReportError(`No Playwright report found in ${file.name}. It needs to contain a blob report, an HTML report or a JSON report.`);
  }
  return found;
}

const require = createRequire(import.meta.url);
const playwrightCli = join(dirname(require.resolve('@playwright/test/package.json')), 'cli.js');
export const playwrightVersion: string = require('@playwright/test/package.json').version;

function merge(dir: string, output: string, configPath?: string): Promise<{ code: number; log: string }> {
  return new Promise((done, reject) => {
    const args = [playwrightCli, 'merge-reports', '--reporter=json', ...(configPath ? ['-c', configPath] : []), dir];
    const child = spawn(process.execPath, args, { cwd: dirname(dir), windowsHide: true, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: output, PLAYWRIGHT_JSON_OUTPUT_NAME: output, FORCE_COLOR: '0' } });
    let log = '';
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    child.on('error', reject);
    child.on('close', code => done({ code: code ?? 1, log }));
  });
}

/** Blob reports are Playwright's private format, so Playwright itself merges them. */
async function mergeBlobs(blobs: Found[], work: string, warnings: string[]): Promise<Found> {
  const attempt = async (configPath?: string) => {
    const dir = await mkdtemp(join(work, 'merge-'));
    // Shards from different jobs often share a file name, so number them.
    for (const [i, blob] of blobs.entries()) await copyFile(blob.blobPath!, join(dir, `report-${String(i + 1).padStart(4, '0')}.zip`));
    const output = join(work, `${randomUUID()}.json`);
    return { dir, output, ...(await merge(dir, output, configPath)) };
  };
  let result = await attempt();
  if (/different test directories/.test(result.log)) {
    const tests = join(work, 'tests');
    await mkdir(tests, { recursive: true });
    const configPath = join(work, 'merge.config.mjs');
    await writeFile(configPath, `export default { testDir: ${JSON.stringify(tests)} };`);
    result = await attempt(configPath);
    warnings.push('These shards ran in different folders, so file paths are relative to the test folder.');
  }
  if (!existsSync(result.output)) {
    if (/newer version of Playwright/.test(result.log)) {
      throw new ImportError(`This blob report was made by a newer Playwright than the ${playwrightVersion} installed here. ${process.env.PROSCENIUM_LAUNCHED ? 'Check for a Proscenium update on the Connections page' : 'Run "npm install @playwright/test@latest" in Proscenium'}, then import it again.`);
    }
    const reason = result.log.split('\n').map(l => l.trim()).filter(l => /error/i.test(l))[0] ?? result.log.trim().split('\n').pop();
    throw new ImportError(`Playwright couldn’t merge these blob reports: ${reason || 'no reason given'}`);
  }
  const report = parseJsonReport(parseJson(await readFile(result.output, 'utf8'), 'The merged report'));
  const base = resolve(result.dir) + sep;
  return {
    kind: 'blob', label: blobs.map(b => b.label).join(', '), report,
    fetch: async (path, to) => {
      const full = resolve(path);
      // Only ever copy files the merge itself unpacked.
      if (!full.startsWith(base) || !existsSync(full)) return false;
      await copyFile(full, to);
      return true;
    },
  };
}

const isText = (type: string) => /^text\/|json|xml|markdown/.test(type) && !/svg|html/.test(type);

export class Store {
  readonly db: Db;
  readonly dataDir: string;
  constructor(db: Db, dataDir: string) { this.db = db; this.dataDir = dataDir; }

  attachmentPath(sha: string) { return join(this.dataDir, 'attachments', sha.slice(0, 2), sha); }

  private async keep(attachment: ParsedAttachment, fetch: Fetch, work: string): Promise<{ sha: string | null; size: number }> {
    const temp = join(work, randomUUID());
    if (attachment.body) await writeFile(temp, attachment.body);
    else if (!attachment.path || !(await fetch(attachment.path, temp))) return { sha: null, size: 0 };
    if (isText(attachment.contentType) && (await stat(temp)).size < 20 * 1024 * 1024) await writeFile(temp, redact(await readFile(temp, 'utf8')));
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(temp)) hash.update(chunk as Buffer);
    const sha = hash.digest('hex');
    const { size } = await stat(temp);
    const target = this.attachmentPath(sha);
    if (existsSync(target)) await rm(temp);
    else {
      await mkdir(dirname(target), { recursive: true });
      await rename(temp, target);
    }
    return { sha, size };
  }

  /** Imports files as a single run. */
  /** How many imports are being read right now. */
  importing = 0;

  async import(files: StagedFile[], work: string, options: ImportOptions = {}): Promise<{ id: string; name: string }> {
    const open: Archive[] = [];
    this.importing++;
    const warnings: string[] = [...(options.warnings ?? [])];
    try {
      const all: Found[] = [];
      for (const file of files) {
        try { all.push(...await discover(file, work, open)); } catch (e) { if (!options.skipEmpty || !(e instanceof NoReportError)) throw e; }
      }
      if (options.folder) {
        const base = resolve(options.folder) + sep;
        for (const f of all) f.fetch = async (path, to) => {
          const full = resolve(path);
          if (!full.startsWith(base) || !existsSync(full)) return false;
          await copyFile(full, to);
          return true;
        };
      }
      if (!all.length) throw new NoReportError('None of these files contain a Playwright report.');

      // One artifact often holds the same run in several formats. Use the richest one only.
      const kind = (['blob', 'html', 'json'] as const).find(k => all.some(f => f.kind === k))!;
      let chosen = all.filter(f => f.kind === kind);
      if (chosen.length < all.length) warnings.push(`Used the ${kind === 'html' ? 'HTML' : kind} report and ignored ${all.length - chosen.length} other report${all.length - chosen.length === 1 ? '' : 's'} in the same import.`);
      const parts = chosen.length;
      if (kind === 'blob') chosen = [await mergeBlobs(chosen, work, warnings)];
      const report = combine(chosen.map(f => f.report!));
      if (!report.tests.length && !report.globalErrors.length) throw new ImportError('This report has no tests in it.');

      // Copy files before opening the transaction, which has to stay synchronous.
      const kept = new Map<ParsedAttachment, { sha: string | null; size: number }>();
      for (const source of chosen) {
        for (const test of source.report!.tests) for (const attempt of test.attempts) for (const a of attempt.attachments) kept.set(a, await this.keep(a, source.fetch, work));
      }
      const missing = [...kept.values()].filter(k => !k.sha).length;
      if (missing) warnings.push(`${missing} attachment${missing === 1 ? ' was' : 's were'} listed but not included in the import.`);

      const id = randomUUID().slice(0, 8);
      const name = options.name?.trim() || files[0].name.replace(/\.(zip|json|html)$/i, '') + (files.length > 1 ? ` + ${files.length - 1} more` : '');
      this.save(id, name, kind, parts, files, report, kept, warnings, options);
      return { id, name };
    } finally {
      this.importing--;
      for (const zip of open) zip.close();
    }
  }

  private save(id: string, name: string, kind: SourceKind, parts: number, files: StagedFile[], report: ParsedReport, kept: Map<ParsedAttachment, { sha: string | null; size: number }>, warnings: string[], options: ImportOptions) {
    const { db } = this;
    const addTest = db.prepare('INSERT INTO tests (run_id, key, file, line, title, path, project, outcome, duration_ms, attempts, fingerprint, headline, kind, message) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const addAttempt = db.prepare('INSERT INTO attempts (test_id, retry, status, duration_ms, started_at, errors, stdout, stderr) VALUES (?,?,?,?,?,?,?,?)');
    const addAttachment = db.prepare('INSERT INTO attachments (attempt_id, name, content_type, sha, size) VALUES (?,?,?,?,?)');
    db.exec('BEGIN');
    try {
      db.prepare('INSERT INTO runs (id, name, imported_at, started_at, duration_ms, source, files, branch, commit_sha, pw_version, is_sample, warnings, global_errors, external_id, source_url, rerun_of, pipeline) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        id, name, Date.now(), Math.round(options.startedAt ?? report.startedAt), report.durationMs, kind, JSON.stringify(parts > files.length ? [...files.map(f => f.name), `${parts} shards`] : files.map(f => f.name)),
        options.branch ?? report.branch, report.commit ?? options.commit ?? null, report.version, options.isSample ? 1 : 0, JSON.stringify(warnings), JSON.stringify(report.globalErrors.map(redact)), options.externalId ?? null, options.sourceUrl ?? null, options.rerunOf ?? null, options.pipeline ?? null);
      for (const test of report.tests) {
        const error = test.outcome === 'failed' || test.outcome === 'flaky' ? test.attempts.find(a => a.errors.length)?.errors[0] : undefined;
        const failing = test.outcome === 'failed' || test.outcome === 'flaky';
        const message = error ? redact(error.message) : failing ? `Finished as "${test.attempts[0]?.status ?? 'unknown'}" without an error message` : null;
        const d = message ? diagnose(message, error?.where ?? `${test.file}:${test.line}`) : null;
        const key = createHash('sha1').update([test.file, ...test.path, test.title, test.project].join('\u0000')).digest('hex').slice(0, 20);
        const testId = addTest.run(id, key, test.file, test.line, test.title, JSON.stringify(test.path), test.project, test.outcome,
          test.attempts.reduce((sum, a) => sum + a.durationMs, 0), test.attempts.length, d?.fingerprint ?? null, d?.headline ?? null, d?.kind ?? null, message ? coreMessage(message) : null).lastInsertRowid;
        for (const a of test.attempts) {
          const errors = a.errors.map(e => ({ message: redact(e.message), snippet: e.snippet ? redact(e.snippet) : null }));
          const attemptId = addAttempt.run(testId, a.retry, a.status, a.durationMs, Math.round(a.startedAt), JSON.stringify(errors), redact(a.stdout), redact(a.stderr)).lastInsertRowid;
          for (const file of a.attachments) {
            const k = kept.get(file)!;
            addAttachment.run(attemptId, file.name, file.contentType, k.sha, k.size);
          }
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Deletes runs, then any attachment files nothing else refers to. */
  async remove(ids: string[]) {
    const shas = new Set<string>();
    const reruns = this.db.prepare('SELECT r.id FROM runs r JOIN tests t ON t.id = r.rerun_of WHERE t.run_id = ?');
    for (const id of [...ids.flatMap(id => reruns.all(id).map(r => r.id as string)), ...ids]) {
      for (const row of this.db.prepare('SELECT DISTINCT a.sha FROM attachments a JOIN attempts t ON t.id = a.attempt_id JOIN tests s ON s.id = t.test_id WHERE s.run_id = ? AND a.sha IS NOT NULL').all(id)) shas.add(row.sha as string);
      this.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
    }
    const used = this.db.prepare('SELECT 1 FROM attachments WHERE sha = ? LIMIT 1');
    for (const sha of shas) if (!used.get(sha)) await rm(this.attachmentPath(sha), { force: true });
  }
}
