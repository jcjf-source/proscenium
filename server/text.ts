import { createHash } from 'node:crypto';

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;
export const stripAnsi = (s: string) => s.replace(ANSI, '');

const SECRET_KEYS = 'authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|app[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|secret|password|passwd|pwd';

/** Best-effort removal of credentials from text before it is stored. */
export function redact(input: string): string {
  return input
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g, '[redacted token]')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, '$1[redacted]@')
    .replace(new RegExp(`((?:cookie|set-cookie)["']?\\s*:\\s*)(?!\\[redacted)[^\\r\\n]+`, 'gi'), '$1[redacted]')
    .replace(new RegExp(`(["']?(?:${SECRET_KEYS})["']?\\s*[:=]\\s*)("[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s"',;&})\\]]+)`, 'gi'), (whole, key: string, value: string) => {
      if (/redacted/.test(value) || /^(Bearer|Basic)$/i.test(value)) return whole;
      const quote = /^["']/.test(value) ? value[0] : '';
      return `${key}${quote}[redacted]${quote}`;
    });
}

export interface Diagnosis { fingerprint: string; headline: string; kind: string }

/** The human part of a Playwright error: no colours, code frame, call log or stack. */
export function coreMessage(raw: string): string {
  const lines = stripAnsi(raw).replace(/\r/g, '').split('\n');
  const end = lines.findIndex(l => /^\s*at .+:\d+:\d+\)?$/.test(l) || /^\s*>?\s*\d+ \|/.test(l));
  return (end === -1 ? lines : lines.slice(0, end)).join('\n').trim();
}

/** Leaves out the parts that change each time, such as ids and numbers. */
export const normalise = (s: string) => s
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
  .replace(/\b[0-9a-f]{12,}\b/gi, '<hex>')
  .replace(/https?:\/\/[^\s"')]+/g, url => url.replace(/[?#].*$/, '').replace(/\/\d+(?=\/|$)/g, '/<n>'))
  .replace(/\d+(?:\.\d+)?/g, '<n>')
  .replace(/\s+/g, ' ')
  .trim();

const field = (text: string, label: RegExp) => {
  const m = text.match(new RegExp(`^\\s*${label.source}\\s*:\\s*(.+)$`, 'mi'));
  return m ? m[1].trim() : null;
};
const clip = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Turns an error into a stable key (so the same problem groups across tests and
 * runs) plus a short description. `where` separates bare value assertions, which
 * otherwise look alike ("Expected: 1, Received: 2").
 */
export function diagnose(raw: string, where: string): Diagnosis {
  const full = stripAnsi(raw).replace(/\r/g, '');
  const core = coreMessage(raw);
  const first = core.split('\n')[0].replace(/^(?:TimeoutError|Error):\s*/, '') || 'Unknown error';
  const locator = field(full, /Locator/) ?? full.match(/waiting for ((?:getBy|locator|frameLocator)[^\n]+)/)?.[1]?.trim() ?? null;
  const expected = field(full, /Expected(?: [a-z]+)*/);
  const received = field(full, /Received(?: [a-z]+)*/);

  let kind: string;
  let headline: string;
  let key: string;

  const net = full.match(/net::ERR_[A-Z_]+|\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT)\b/);
  const action = first.match(/^(?:locator|page|frame|elementHandle)\.(\w+): (?:Test timeout|Timeout)/);
  const matcher = first.match(/^expect\((?:locator|page|received)\)\.(not\.)?(\w+)/);

  if (net) {
    kind = 'Network';
    const target = full.match(/https?:\/\/[^\s"')]+/)?.[0]?.replace(/[?#].*$/, '');
    headline = target ? `${net[0]} from ${target}` : net[0];
    key = `net|${net[0]}|${target ? normalise(target) : ''}`;
  } else if (/Target (?:page, context or browser|closed)|browser has been closed|Page crashed/i.test(first)) {
    kind = 'Browser closed';
    headline = first;
    key = `browser|${normalise(first)}`;
  } else if (action) {
    kind = 'Element not ready';
    headline = locator ? `Couldn’t ${action[1]} ${locator}` : first;
    key = `action|${action[1]}|${locator ?? where}`;
  } else if (/^Test timeout of/.test(first)) {
    kind = 'Test timeout';
    headline = locator ? `Timed out waiting for ${locator}` : 'The test ran out of time';
    key = `timeout|${locator ?? where}`;
  } else if (matcher) {
    kind = 'Assertion';
    const name = `${matcher[1] ? 'not ' : ''}${matcher[2]}`;
    if (locator) {
      headline = expected ? `${locator} should be ${expected}` : `${locator} failed ${name}`;
      if (/contain/i.test(matcher[2]) && expected) headline = `${locator} should contain ${expected}`;
      if (/visible/i.test(matcher[2])) headline = `${locator} ${matcher[1] ? 'should be hidden' : 'never appeared'}`;
      key = `expect|${name}|${locator}|${normalise(expected ?? '')}`;
    } else {
      headline = expected && received ? `Expected ${expected}, received ${received}` : first;
      key = `expect|${name}|${where}`;
    }
  } else if (/^(?:TypeError|ReferenceError|SyntaxError|RangeError)/.test(first)) {
    kind = 'Error in test code';
    headline = first;
    key = `code|${normalise(first)}|${where}`;
  } else {
    kind = 'Error';
    headline = first;
    key = `other|${normalise(first)}`;
  }
  return { kind, headline: clip(headline, 140), fingerprint: createHash('sha1').update(key).digest('hex').slice(0, 16) };
}
