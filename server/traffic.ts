import { Archive, type Entry } from './archive.ts';
import { redact, stripAnsi } from './text.ts';

export interface ApiCall {
  method: string; url: string; status: number | null; failure: string | null; startedAt: number | null; durationMs: number | null;
  /** 'page' is a request the page made, 'test' one the test sent itself through Playwright. */
  kind: 'page' | 'test';
  /** The test answered this call itself, so it never reached the real API. */
  mocked: boolean;
  contentType: string | null; requestBody: string | null; responseBody: string | null; traceIds: { header: string; value: string }[];
}

const MAX_FILES = 200;
const MAX_LINE = 1024 * 1024;
const MAX_SCAN = 256 * 1024 * 1024;
const MAX_CALLS = 500;
const MAX_BODY_READ = 64 * 1024;
const MAX_BODY = 4096;
const MAX_URL = 2000;

const NO_ANSWER = 'No response was recorded';
const BLOCKED = ' (blocked by the test)';
/** Wording for a cancelled request in Chromium, Firefox and WebKit. */
const ABORTED = /ERR_ABORTED|NS_BINDING_ABORTED|cancell?ed/i;
/** Cut short because the test ended, not because of the server. */
const TORN_DOWN = /context disposed|has been closed|target closed/i;

const NOISE_HOST = /(^|\.)(google-analytics\.com|analytics\.google\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|segment\.(io|com)|mixpanel\.com|amplitude\.com|hotjar\.(com|io)|fullstory\.com|sentry\.io|bugsnag\.com|nr-data\.net|clarity\.ms|posthog\.com|heapanalytics\.com|heap\.io|plausible\.io|matomo\.cloud|pendo\.io|logrocket\.(io|com)|lr-ingest\.(io|com)|bat\.bing\.com|px\.ads\.linkedin\.com|analytics\.tiktok\.com|events\.launchdarkly\.com|connect\.facebook\.net)$|(^|\.)browser-intake-[\w-]+\.com$/i;
const NOISE_PATH = /^\/[gjr]\/collect$|^\/api\/\d+\/(?:envelope|store)\/?$/;

const TRACE_HEADER = /^(?:x-datadog-(?:trace|parent)-id|traceparent|(?:x-)?(?:request|correlation|trace|transaction)-?id|x-b3-(?:traceid|spanid)|b3|x-amzn-trace-id|x-amzn?-request-?id|x-ms-(?:client-|correlation-)?request-id|x-cloud-trace-context|uber-trace-id|cf-ray)$/i;

// ---- Redaction ----

const secretName = (name: string) =>
  /passw|passcode|passphrase|passwd|pwd|token|secret|signature|credential|authori[sz]ation|cookie|(?:api|app|private|access|subscription|account)[-_]?key|session[-_]?(?:id|key)|card[-_]?(?:number|no)$/i.test(name)
  || /(?:^|[-_.])(?:auth|pass|otp|pin|pan|cvv|cvc|sig|jwt|sid)$/i.test(name) || /(?:Otp|Pin|Cvv|Cvc|Jwt|Sig)$/.test(name);
// "code" and "key" are often a secret in a URL, but in a body they are usually the error code that explains the failure.
const secretParam = (name: string) => secretName(name) || /(?:^|[-_.])(?:key|sign|ticket|assertion|session)$|Key$|^(?:auth|oauth|verification|reset|login|access)?[-_]?code$/i.test(name);

const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
const redactQuery = (text: string) => text.replace(/(^|[?&#;]|\\u0026)([\w.$%[\]-]{1,64})=([^&\s"'<>#\\]+)/g, (whole, lead: string, name: string) => (secretParam(decode(name)) ? `${lead}${name}=[redacted]` : whole));

function cleanUrl(url: string): string {
  const clean = redact(redactQuery(url.replace(/^([a-z][\w+.-]*:\/\/)[^/?#]*@/i, '$1[redacted]@')));
  return clean.length > MAX_URL ? `${clean.slice(0, MAX_URL)}…` : clean;
}

/** Where the value starting at `start` ends. An unclosed one, cut off by the read limit, runs to the end of the text. */
function valueEnd(text: string, start: number): number {
  const quote = /\\{0,7}["']/y;
  quote.lastIndex = start;
  const open = quote.exec(text)?.[0];
  if (open) {
    const mark = open.at(-1)!;
    for (let i = text.indexOf(mark, quote.lastIndex); i !== -1; i = text.indexOf(mark, i + 1)) {
      let slashes = 0;
      while (text[i - 1 - slashes] === '\\') slashes++;
      // More backslashes than the opening quote had means a quote inside the value.
      if (slashes < open.length) return i + 1;
    }
    return text.length;
  }
  if (text[start] === '{' || text[start] === '[') {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === '{' || text[i] === '[') depth++;
      else if ((text[i] === '}' || text[i] === ']') && --depth === 0) return i + 1;
    }
    return text.length;
  }
  const number = /-?\d[\d.]*/y;
  number.lastIndex = start;
  return number.test(text) ? number.lastIndex : start;
}

/** Blanks secret JSON fields, including those in JSON that is itself a string inside JSON. */
function redactFields(text: string): string {
  const field = /(\\{0,7}["'])([\w.$ -]{1,64})\1\s*:\s*/g;
  let out = '';
  let from = 0;
  for (let m = field.exec(text); m; m = field.exec(text)) {
    if (!secretName(m[2])) continue;
    const start = field.lastIndex;
    const end = valueEnd(text, start);
    if (end === start) continue;
    out += `${text.slice(from, start)}${m[1]}[redacted]${m[1]}`;
    from = field.lastIndex = end;
  }
  return out + text.slice(from);
}

const redactXml = (text: string) => text.replace(/(<([\w:.-]{1,64})(?:\s[^<>]{0,200})?>)[^<]+/g, (whole, open: string, name: string) => (secretName(name) ? `${open}[redacted]` : whole));
const cleanBody = (text: string) => redact(redactQuery(redactXml(redactFields(text))));

// ---- Reading ----

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const parse = (line: Buffer): Json | null => { try { return obj(JSON.parse(line.toString('utf8'))); } catch { return null; } };

interface Budget { left: number }

/** Yields each line, or null for one that is too long to hold. Throws if the entry is damaged or the budget runs out. */
async function* lines(zip: Archive, entry: Entry, budget: Budget): AsyncGenerator<Buffer | null> {
  let parts: Buffer[] = [];
  let size = 0;
  const take = () => {
    const line = size > MAX_LINE ? null : Buffer.concat(parts);
    parts = [];
    size = 0;
    return line;
  };
  for await (const data of await zip.stream(entry)) {
    const chunk = data as Buffer;
    budget.left -= chunk.length;
    if (budget.left < 0) throw new Error('Too much to read');
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(10, from);
      const end = newline === -1 ? chunk.length : newline;
      size += end - from;
      if (size > MAX_LINE) parts = [];
      else if (end > from) parts.push(chunk.subarray(from, end));
      if (newline === -1) break;
      yield take();
      from = newline + 1;
    }
  }
  if (size) yield take();
}

const eventType = (line: Buffer) => line.toString('latin1', 0, 400).match(/"type":\s*"([\w-]+)"/)?.[1];

/** One moment on both clocks: network entries only carry monotonic time. */
interface Clock { wall: number; mono: number; startsRecording: boolean }

async function readClock(zip: Archive, entry: Entry | undefined): Promise<Clock | null> {
  if (!entry) return null;
  try {
    let seen = 0;
    for await (const line of lines(zip, entry, { left: 16 * 1024 * 1024 })) {
      if (++seen > 200) break;
      if (!line || !/^(?:context-options|before|action)$/.test(eventType(line) ?? '')) continue;
      const event = parse(line) ?? {};
      const isContext = event.type === 'context-options';
      // Traces in format 6 and older have no monotonic time here, but their actions carry both clocks.
      const mono = num(isContext ? event.monotonicTime : event.startTime);
      const wall = num(event.wallTime);
      if (mono && wall) return { wall, mono, startsRecording: isContext };
    }
  } catch { /* fall back to the entry's own date */ }
  return null;
}

interface Found { call: ApiCall; mono: number | null; rawUrl: string; request: Json; response: Json }

const failed = (c: ApiCall) => c.failure !== null || (c.status ?? 0) >= 400;
const byTime = (a: ApiCall, b: ApiCall) => (a.startedAt ?? Infinity) === (b.startedAt ?? Infinity) ? 0 : (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity);

/** Failures first, then the most recent, which are nearest to whatever went wrong. */
const prune = (found: Found[]) => found.sort((a, b) => Number(failed(b.call)) - Number(failed(a.call)) || (b.call.startedAt ?? 0) - (a.call.startedAt ?? 0)).splice(MAX_CALLS);

function headersOf(side: Json): { name: string; value: string }[] {
  return Array.isArray(side.headers) ? side.headers.map(obj).map(h => ({ name: str(h.name).toLowerCase(), value: str(h.value) })) : [];
}

function resourceType(snapshot: Json, request: Json, mime: string): string {
  const type = str(snapshot._resourceType).toLowerCase();
  if (type) return type;
  // Older traces don't record the type.
  const dest = headersOf(request).find(h => h.name === 'sec-fetch-dest')?.value;
  if (dest) return dest === 'empty' ? 'fetch' : dest;
  return /json/i.test(mime) ? 'fetch' : 'other';
}

function readCall(event: Json, clock: Clock | null): Found | null {
  if (event.type !== 'resource-snapshot') return null;
  const snapshot = obj(event.snapshot);
  const request = obj(snapshot.request);
  const response = obj(snapshot.response);
  const rawUrl = str(request.url);
  const method = str(request.method).toUpperCase();
  if (!/^https?:\/\//i.test(rawUrl) || !URL.canParse(rawUrl) || !/^[A-Z-]{1,20}$/.test(method)) return null;

  const mono = num(snapshot._monotonicTime);
  const time = num(snapshot.time);
  // A page shared between tests keeps its earlier tests' traffic in the file.
  if (clock?.startsRecording && mono !== null && mono + Math.max(0, time ?? 0) < clock.mono) return null;

  const mime = str(obj(response.content).mimeType).split(';')[0].trim().toLowerCase();
  const kind = snapshot._apiRequest || snapshot._apiRequestRef ? 'test' : 'page';
  const code = num(response.status);
  const status = code !== null && code >= 100 && code <= 599 ? code : null;
  const reason = str(response._failureText);
  const failure = reason ? shortReason(reason) + (snapshot._wasAborted ? BLOCKED : '') : status === null ? NO_ANSWER : null;

  if (kind === 'page') {
    const type = resourceType(snapshot, request, mime);
    const url = new URL(rawUrl);
    if (NOISE_HOST.test(url.hostname) || NOISE_PATH.test(url.pathname)) return null;
    if (type === 'document' ? !(failure ? !ABORTED.test(failure) : status! >= 400) : type !== 'fetch' && type !== 'xhr') return null;
  }

  const dated = Date.parse(str(snapshot.startedDateTime));
  const startedAt = clock && mono !== null ? clock.wall + mono - clock.mono : Number.isFinite(dated) ? dated : null;
  const traceIds = new Map<string, { header: string; value: string }>();
  for (const { name, value } of [...headersOf(request), ...headersOf(response)]) {
    if (traceIds.size < 12 && TRACE_HEADER.test(name) && /^[\w.:;=,/+|-]{1,200}$/.test(value)) traceIds.set(`${name} ${value}`, { header: name, value: redact(value) });
  }
  return {
    mono, rawUrl, request, response,
    call: {
      method, url: cleanUrl(rawUrl), status, failure, kind, mocked: !!snapshot._wasFulfilled,
      startedAt: startedAt === null ? null : Math.round(startedAt),
      durationMs: time !== null && time >= 0 ? Math.round(time) : null,
      contentType: mime && mime !== 'x-unknown' ? mime.slice(0, 100) : null,
      requestBody: null, responseBody: null, traceIds: [...traceIds.values()],
    },
  };
}

const shortReason = (message: string) => redact(redactQuery(stripAnsi(message).trim().split('\n')[0])).slice(0, 300);

const samePath = (asked: string, sent: string) => {
  const path = (s: string) => s.replace(/^https?:\/\/[^/?#]*/i, '').replace(/[?#].*$/, '').replace(/^\.?\/*/, '');
  return path(sent).endsWith(path(asked));
};

/** Requests sent by the test don't say why they failed, but the action that sent them does. */
async function explain(zip: Archive, entry: Entry, waiting: Found[], budget: Budget) {
  const open = new Map<unknown, { start: number; url: string }>();
  const failures: { start: number; end: number; url: string; message: string }[] = [];
  try {
    for await (const line of lines(zip, entry, budget)) {
      const type = line && eventType(line);
      if (type !== 'before' && type !== 'after' && type !== 'action') continue;
      const event = parse(line!) ?? {};
      if (type !== 'after' && event.class === 'APIRequestContext' && open.size < 10_000) open.set(event.callId, { start: num(event.startTime) ?? Infinity, url: str(obj(event.params).url) });
      if (type === 'before') continue;
      const action = open.get(event.callId);
      open.delete(event.callId);
      const message = str(obj(event.error).message);
      const end = num(event.endTime);
      if (action && message && end !== null) failures.push({ ...action, end, message });
    }
  } catch { /* the reasons found so far still help */ }
  for (const { call, mono, rawUrl } of waiting) {
    const during = failures.filter(f => mono !== null && f.start <= mono && mono <= f.end);
    const match = during.find(f => samePath(f.url, rawUrl)) ?? (during.length === 1 ? during[0] : undefined);
    if (!match) continue;
    call.failure = shortReason(match.message) || NO_ANSWER;
    call.durationMs = Math.round(match.end - mono!);
  }
}

const isTextBody = (mime: string) => /^text\/|[/+]json|[/+]xml|x-www-form-urlencoded|graphql|ndjson/i.test(mime);

async function readBody(zip: Archive, files: Map<string, Entry>, part: Json): Promise<string | null> {
  if (!isTextBody(str(part.mimeType))) return null;
  const name = str(part._file) || (str(part._sha1) && `resources/${str(part._sha1)}`);
  const entry = files.get(name);
  let text = part.encoding === 'base64' ? '' : str(part.text).slice(0, MAX_BODY_READ);
  let cut = str(part.text).length > MAX_BODY_READ;
  if (entry) {
    try { text = await zip.head(entry, MAX_BODY_READ); } catch { return null; }
    cut = entry.uncompressedSize > MAX_BODY_READ;
  }
  if (!text || text.includes('\0')) return null;
  const clean = cleanBody(text);
  if (clean.length > MAX_BODY) return `${clean.slice(0, MAX_BODY)}…`;
  if (!cut) return clean;
  // A token split by the read limit may no longer look like one, so drop the last word.
  let end = clean.length;
  while (end > 0 && !/[\s"',;&]/.test(clean[end - 1])) end--;
  return `${clean.slice(0, end)}…`;
}

/**
 * Lists the API calls recorded in a Playwright trace, oldest first. The format is private to Playwright, so
 * anything unfamiliar is skipped. `truncated` means some calls are missing, because of a limit or damage.
 */
export async function readTraffic(tracePath: string): Promise<{ calls: ApiCall[]; truncated: boolean }> {
  const zip = await Archive.open(tracePath, 'This trace');
  try {
    const files = new Map(zip.entries.map(e => [e.fileName, e]));
    const networks = zip.entries.filter(e => /(^|[^/])\.network$/.test(e.fileName));
    let truncated = networks.length > MAX_FILES;
    const found: Found[] = [];
    const scan = { left: MAX_SCAN };
    const explaining = { left: MAX_SCAN };
    for (const entry of networks.slice(0, MAX_FILES)) {
      const trace = files.get(entry.fileName.replace(/network$/, 'trace'));
      const clock = await readClock(zip, trace);
      const waiting: Found[] = [];
      try {
        for await (const line of lines(zip, entry, scan)) {
          if (line && !line.length) continue;
          const event = line && parse(line);
          if (!event) { truncated = true; continue; }
          const next = readCall(event, clock);
          if (!next) continue;
          found.push(next);
          if (next.call.kind === 'test' && next.call.failure === NO_ANSWER && waiting.length < MAX_CALLS) waiting.push(next);
          if (found.length >= MAX_CALLS * 4) { prune(found); truncated = true; }
        }
      } catch { truncated = true; }
      if (waiting.length && trace) await explain(zip, trace, waiting, explaining);
    }
    if (prune(found).length) truncated = true;
    for (const { call, request, response } of found) {
      call.requestBody = await readBody(zip, files, obj(request.postData));
      call.responseBody = await readBody(zip, files, obj(response.content));
    }
    return { calls: found.map(f => f.call).sort(byTime), truncated };
  } finally { zip.close(); }
}

/** The addresses a trace's test used: the one it was set up with, then pages it opened, then its API calls. */
export async function traceHosts(tracePath: string): Promise<string[]> {
  const hosts: string[] = [];
  const add = (url: unknown) => { const host = /^https?:/i.test(str(url)) ? URL.parse(str(url))?.host : null; if (host && !hosts.includes(host)) hosts.push(host); };
  const zip = await Archive.open(tracePath, 'This trace');
  try {
    const opened: unknown[] = [];
    const budget = { left: 32 * 1024 * 1024 };
    for (const entry of zip.entries.filter(e => /\.trace$/.test(e.fileName) && !/(^|\/)test\.trace$/.test(e.fileName)).slice(0, 20)) {
      try {
        for await (const line of lines(zip, entry, budget)) {
          const type = line && eventType(line);
          if (type !== 'context-options' && type !== 'before' && type !== 'action') continue;
          const event = parse(line!) ?? {};
          if (type === 'context-options') add(obj(event.options).baseURL);
          else if (event.method === 'goto') opened.push(obj(event.params).url);
        }
      } catch { /* what was found so far still helps */ }
    }
    opened.forEach(add);
  } finally { zip.close(); }
  if (!hosts.length) for (const { url } of (await readTraffic(tracePath)).calls) add(url);
  return hosts;
}

// ---- Suspects ----

/** Clocks and rounding differ slightly between the report and the trace. */
const SLACK = 100;
/** Added to the rank of a call made after the failure. Not ruled out: Playwright leaves browser start-up out of a test's duration, so a caller's failure time can be early. */
const LATE = 10;
/** How long a page request must have been waiting before the lack of an answer means something. */
const LONG_WAIT = 2000;
/** Pages cancel requests all the time, but one cancelled after this long was probably given up on. */
const GAVE_UP = 5000;

/** The calls most likely to be behind a failure, best first. Empty when nothing stands out. */
export function suspects(calls: ApiCall[], failedAt: number | null): ApiCall[] {
  const sorted = [...calls].sort(byTime);
  const end = (c: ApiCall) => (c.startedAt === null ? null : c.startedAt + (c.durationMs ?? 0));
  const inTime = (c: ApiCall) => failedAt === null || c.startedAt === null || c.startedAt <= failedAt + SLACK;
  const key = (c: ApiCall) => `${c.method} ${c.url} ${c.requestBody ?? ''}`;
  const lastSuccess = new Map<string, number>();
  sorted.forEach((c, i) => { if (!failed(c) && inTime(c) && (failedAt === null || (end(c) ?? 0) <= failedAt + SLACK)) lastSuccess.set(key(c), i); });

  /** 0 is most suspicious, null is not a suspect. */
  const rank = (c: ApiCall): number | null => {
    if (!failed(c) || c.failure?.endsWith(BLOCKED)) return null;
    if (c.failure === NO_ANSWER || TORN_DOWN.test(c.failure ?? '')) {
      if (failedAt === null || c.startedAt === null || failedAt - c.startedAt < LONG_WAIT) return null;
      return c.kind === 'test' ? 0 : 2;
    }
    if (c.failure && ABORTED.test(c.failure)) return failedAt !== null && c.startedAt !== null && (c.durationMs ?? 0) >= GAVE_UP && end(c)! < failedAt ? 2 : null;
    return (c.failure || c.status! >= 500 ? 0 : 1) + (inTime(c) ? 0 : LATE);
  };

  const best = new Map<string, { call: ApiCall; rank: number }>();
  sorted.forEach((call, i) => {
    const r = rank(call);
    if (r === null || (lastSuccess.get(key(call)) ?? -1) > i) return;
    // Repeats of one failing call would crowd out the others, so keep the worst, then the latest.
    const known = best.get(key(call));
    if (!known || r <= known.rank) best.set(key(call), { call, rank: r });
  });
  return [...best.values()].sort((a, b) => a.rank - b.rank || (end(b.call) ?? 0) - (end(a.call) ?? 0)).slice(0, 5).map(b => b.call);
}
