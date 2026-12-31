import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { ApiDocError, findOperation, readApiPdf } from './apidocs.ts';
import type { Store } from './ingest.ts';
import { redact } from './text.ts';
import { readTraffic, suspects } from './traffic.ts';
import type { ApiCall, ApiDoc, ApiOperation, TestApi, TestCall } from '../shared/types.ts';

type Row = Record<string, any>;
type Traffic = Awaited<ReturnType<typeof readTraffic>>;

/** The user's API documents, and the calls failing tests made to those APIs. */
export class Docs {
  private readonly store: Store;
  /** Traces can take a moment to read, and people move back and forth between a few tests. */
  private recent = new Map<string, Promise<Traffic>>();
  /** PDFs are read one at a time, as the reader's memory limit covers the whole app. */
  private reading: Promise<unknown> = Promise.resolve();
  constructor(store: Store) { this.store = store; }

  list(): ApiDoc[] {
    return (this.store.db.prepare('SELECT * FROM api_docs ORDER BY added_at DESC, rowid DESC').all() as Row[])
      .map(r => ({ id: r.id, name: r.name, title: r.title, hosts: JSON.parse(r.hosts), pages: r.pages, addedAt: r.added_at, warnings: JSON.parse(r.warnings), operations: JSON.parse(r.operations) }));
  }

  /** Adds a PDF. One with the same file name is replaced, so a new edition takes over from the old one and keeps its addresses. */
  async add(name: string, bytes: Uint8Array): Promise<ApiDoc> {
    const { title, pages, operations, warnings } = await (this.reading = this.reading.catch(() => {}).then(() => readApiPdf(bytes))) as Awaited<ReturnType<typeof readApiPdf>>;
    if (!operations.length) throw new ApiDocError(`No API endpoints were found in ${name}. Proscenium looks for lines such as “GET /accounts/{id}”.`);
    const known = this.list().find(d => d.name === name);
    const doc: ApiDoc = { id: known?.id ?? randomUUID().slice(0, 8), name, title, hosts: known?.hosts ?? hostsIn(operations), pages, addedAt: Date.now(), warnings, operations };
    const { db } = this.store;
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM api_docs WHERE name = ?').run(name);
      db.prepare('INSERT INTO api_docs (id, name, title, hosts, pages, added_at, warnings, operations) VALUES (?,?,?,?,?,?,?,?)').run(doc.id, name, title, JSON.stringify(doc.hosts), pages, doc.addedAt, JSON.stringify(warnings), JSON.stringify(operations));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return doc;
  }

  /** Sets where a document's system runs, from addresses as people paste them. */
  setHosts(id: string, text: string) {
    const hosts = text.split(/[\s,]+/).filter(Boolean).map(part => {
      const url = URL.parse(/^https?:\/\//i.test(part) ? part : `https://${part}`);
      if (!url || !/^[\w.-]+(?::\d+)?$/.test(url.host)) throw new ApiDocError(`“${part}” isn’t a web address. Use one like https://api.example.com`);
      return url.host;
    });
    this.store.db.prepare('UPDATE api_docs SET hosts = ? WHERE id = ?').run(JSON.stringify([...new Set(hosts)]), id);
  }

  remove(id: string) { this.store.db.prepare('DELETE FROM api_docs WHERE id = ?').run(id); }

  async calls(testId: number, retry: number): Promise<TestApi | null> {
    const { db } = this.store;
    const attempt = db.prepare('SELECT * FROM attempts WHERE test_id = ? AND retry = ? ORDER BY id LIMIT 1').get(testId, retry) as Row | undefined;
    if (!attempt) return null;
    const docs = this.list();
    const trace = db.prepare("SELECT sha FROM attachments WHERE attempt_id = ? AND name = 'trace' AND sha IS NOT NULL LIMIT 1").get(attempt.id) as Row | undefined;
    let problem: string | null = null;
    if (trace && existsSync(this.store.attachmentPath(trace.sha))) {
      try {
        const { calls, truncated } = await this.traffic(trace.sha);
        const failedAt = attempt.status === 'passed' || attempt.status === 'skipped' ? null : attempt.started_at + attempt.duration_ms;
        const likely = failedAt === null ? [] : suspects(calls, failedAt);
        const rest = calls.filter(c => !likely.includes(c));
        if (calls.length) return { from: 'trace', calls: [...likely, ...rest].map(c => describe(c, likely.includes(c), docs)), truncated, problem };
      } catch { problem = 'The trace for this attempt couldn’t be read, so its API calls aren’t shown.'; }
    }
    const named = fromError((JSON.parse(attempt.errors) as { message: string }[]).map(e => e.message).join('\n'));
    return { from: named ? 'error' : 'none', calls: named ? [describe(named, true, docs)] : [], truncated: false, problem };
  }

  private traffic(sha: string) {
    let found = this.recent.get(sha);
    if (!found) {
      found = readTraffic(this.store.attachmentPath(sha));
      found.catch(() => this.recent.delete(sha));
      this.recent.set(sha, found);
      if (this.recent.size > 8) this.recent.delete(this.recent.keys().next().value!);
    }
    return found;
  }
}

/** Without a trace, an error such as "POST https://… 503" still names the call. */
export function fromError(text: string): ApiCall | null {
  const url = text.match(/https?:\/\/[^\s"'<>)\]]+/)?.[0];
  if (!url || !/\/[\w-]+\/|\/api\b/.test(url.replace(/^https?:\/\/[^/]+/, '')) || !/\b(?:GET|POST|PUT|PATCH|DELETE)\b|\b[45]\d\d\b|ECONN|net::ERR|apiRequestContext/.test(text)) return null;
  const before = text.slice(0, text.indexOf(url));
  const method = before.match(/\b(GET|POST|PUT|PATCH|DELETE)\s*$/)?.[1] ?? text.match(/apiRequestContext\.(get|post|put|patch|delete)\b/)?.[1].toUpperCase() ?? null;
  const status = Number(text.replace(url, ' ').match(/\b([45]\d\d)\b(?!\s?ms)/)?.[1]) || null;
  return { method: method ?? '', url: redact(url.replace(/[?#].*/, '').replace(/\/\/[^/]*@/, '//')), status, failure: status ? null : text.match(/net::ERR_\w+|ECONN\w+|ENOTFOUND|ETIMEDOUT/)?.[0] ?? null, startedAt: null, durationMs: null, kind: 'test', mocked: false, contentType: null, requestBody: null, responseBody: null, traceIds: [] };
}

/** Addresses the document itself gives for its system, most used first. */
function hostsIn(operations: ApiOperation[]): string[] {
  const seen = new Map<string, number>();
  for (const m of operations.map(o => o.text).join('\n').matchAll(/https?:\/\/[\w.-]+(?::\d+)?/g)) {
    const host = URL.parse(m[0])?.host;
    if (host?.includes('.')) seen.set(host, (seen.get(host) ?? 0) + 1);
  }
  return [...seen].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([host]) => host);
}

function describe(call: ApiCall, suspect: boolean, docs: ApiDoc[]): TestCall {
  const host = URL.parse(call.url)?.host;
  const own = docs.filter(d => host && d.hosts.includes(host));
  for (const { id, name, operations } of own) {
    const operation = findOperation(operations, call.method || null, call.url);
    if (operation) return { ...call, suspect, doc: { id, name, operation, says: operation.statuses.find(s => s.code === call.status)?.text ?? null } };
  }
  return { ...call, suspect, doc: own.length ? { id: own[0].id, name: own[0].name, operation: null, says: null } : null };
}
