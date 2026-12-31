import { STATUS_CODES } from 'node:http';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

export class ApiDocError extends Error {}

export interface ApiOperation { id: string; method: string; path: string; title: string; page: number; text: string; statuses: { code: number; text: string }[] }
interface ApiDoc { title: string | null; pages: number; operations: ApiOperation[]; warnings: string[] }

const MAX_BYTES = 100 * 1024 ** 2;
const MAX_PAGES = 1500;
const MAX_PAGE_CHARS = 60_000;
const MAX_CHARS = 8_000_000;
const MAX_SECTION = 6_000;
const MAX_STATUS = 400;
const MAX_MS = 60_000;
const MAX_MEMORY = 1.5 * 1024 ** 3;

// ---- Reading lines from the page ----

interface Cell { x: number; x1: number; y: number; size: number; font: string; text: string }
/** One row of text. Table cells, or anything else set well apart, stay separate. */
interface Line { page: number; x: number; y: number; size: number; font: string; cells: Cell[] }
interface Page { cells: Cell[]; height: number }

const makeLine = (page: number, cells: Cell[]): Line => {
  const main = cells.reduce((a, b) => (b.text.length > a.text.length ? b : a));
  return { page, x: cells[0].x, y: main.y, size: main.size, font: main.font, cells };
};
const flat = (l: Line) => l.cells.map(c => c.text).join(' ');
const tabbed = (l: Line) => l.cells.map(c => c.text).join('\t');

function rows(cells: Cell[]): Cell[][] {
  const out: Cell[][] = [];
  for (const c of [...cells].sort((a, b) => a.y - b.y)) {
    const row = out.at(-1);
    // A badge is smaller than the path beside it, so their baselines differ a little.
    if (row && c.y - row[0].y <= 0.45 * Math.min(c.size, row[0].size)) row.push(c); else out.push([c]);
  }
  return out.map(r => r.sort((a, b) => a.x - b.x));
}

/** Joins pieces of text that touch or are a space apart. */
function join(pieces: Cell[]): Cell[] {
  return rows(pieces).flatMap(row => {
    const out: Cell[] = [];
    let long = 0;
    for (const c of row) {
      const last = out.at(-1);
      // Shadows and false bold print the same words twice, almost on top of each other.
      if (last && c.text.trim() && last.text.endsWith(c.text) && c.x1 - last.x1 < 0.3 * c.size) continue;
      const gap = last ? c.x - last.x1 : 0;
      if (!last || gap > 0.9 * Math.min(c.size, last.size)) { out.push({ ...c }); long = c.text.length; continue; }
      last.text += (gap > 0.15 * c.size && !/\s$/.test(last.text) && !/^\s/.test(c.text) ? ' ' : '') + c.text;
      last.x1 = Math.max(last.x1, c.x1);
      if (c.text.length > long) { long = c.text.length; last.size = c.size; last.font = c.font; last.y = c.y; }
    }
    return out.map(c => ({ ...c, text: c.text.replace(/\s+/g, ' ').trim() })).filter(c => c.text);
  });
}

/**
 * Drops what repeats in the margins of several pages: headers, footers and page numbers.
 * A method on its own is kept, as each endpoint may start a page with one.
 */
function dropMargins(pages: Page[]) {
  const seen = new Map<string, number>();
  const keyOf = (c: Cell) => `${Math.round(c.y / 4)}|${c.text.replace(/\d+/g, '#')}`;
  const edges = pages.map(p => {
    const all = rows(p.cells);
    const inMargin = (row: Cell[]) => (row[0].y < p.height * 0.13 || row[0].y > p.height * 0.87) && !ONLY_METHOD.test(row.map(c => c.text).join(' ')) && !parseMarker(makeLine(0, row), 0);
    return [all.slice(0, 3), all.slice(3).slice(-3).reverse()].map(side => { const stop = side.findIndex(row => !inMargin(row)); return stop < 0 ? side : side.slice(0, stop); });
  });
  for (const sides of edges) for (const k of new Set(sides.flat(2).map(keyOf))) seen.set(k, (seen.get(k) ?? 0) + 1);
  const repeats = (c: Cell) => seen.get(keyOf(c))! >= Math.min(3, Math.max(2, pages.length));
  const length = (cells: Cell[]) => cells.reduce((sum, c) => sum + c.text.length, 0);
  pages.forEach((p, i) => {
    const gone = new Set<Cell>();
    // Work inwards and stop at the first row that's mostly new, as that's where the page itself starts.
    for (const side of edges[i]) for (const row of side) { if (length(row.filter(repeats)) < length(row) / 2) break; for (const c of row) gone.add(c); }
    if (gone.size) p.cells = p.cells.filter(c => !gone.has(c));
  });
}

interface Split { above: Cell[]; left: Cell[]; right: Cell[]; below: Cell[]; edge: number }

/** How much of one column is level with a line of the other, or halfway between two. */
function paired(side: Cell[], other: Cell[]): number {
  return side.filter(s => {
    const near = 0.25 * s.size;
    const above = other.findLast(o => o.y <= s.y + near)?.y ?? -Infinity;
    const below = other.find(o => o.y >= s.y - near)?.y ?? Infinity;
    return s.y - above < near || below - s.y < near || (below - above < 3 * s.size && Math.abs(s.y - above - (below - s.y)) < 1);
  }).length / side.length;
}

/**
 * Finds two columns that are read one after the other. A table also has columns, but its rows line up
 * across them, or one cell sits halfway down its neighbour.
 */
function findSplit(cells: Cell[], known: number[]): Split | null {
  const edges = new Map<number, number>();
  for (const c of cells) edges.set(Math.round(c.x), (edges.get(Math.round(c.x)) ?? 0) + 1);
  const sorted = [...cells].sort((a, b) => a.y - b.y);
  const minX = Math.min(...cells.map(c => c.x));
  let best: (Split & { score: number }) | null = null;
  for (const [edge, count] of edges) {
    const sure = known.some(k => Math.abs(k - edge) <= 2);
    if (edge < minX + 80 || count < (sure ? 1 : 3)) continue;
    let from = 0;
    for (let i = 0; i <= sorted.length; i++) {
      const c = sorted[i];
      if (c && !(c.x < edge - 1.5 && c.x1 > edge - 9)) continue;
      const run = sorted.slice(from, i);
      const right = run.filter(r => r.x >= edge - 1.5);
      const left = run.filter(r => r.x < edge - 1.5);
      const start = from;
      from = i + 1;
      if (!left.length || !right.length) continue;
      // Only where both sides have something can they be compared.
      const [top, bottom] = [Math.max(left[0].y, right[0].y) - 10, Math.min(left.at(-1)!.y, right.at(-1)!.y) + 10];
      const [l, r] = [left, right].map(side => side.filter(s => s.y >= top && s.y <= bottom));
      const least = Math.min(l.length, r.length);
      if (least < (sure ? 2 : 4) || least <= (best?.score ?? 0)) continue;
      if (Math.max(paired(l, r), paired(r, l)) >= 0.5) continue;
      best = { above: sorted.slice(0, start), left, right, below: sorted.slice(i), edge, score: least };
    }
  }
  return best;
}

/** Tables often centre each cell in its row. Moves every cell up to the top of its row, so rows read across. */
function levelRows(cells: Cell[]): Cell[] {
  const columns = new Map<number, Cell[]>();
  for (const c of [...cells].sort((a, b) => a.y - b.y)) {
    const x = [...columns.keys()].find(k => Math.abs(k - c.x) < 1.5) ?? c.x;
    columns.set(x, [...columns.get(x) ?? [], { ...c }]);
  }
  const blocks: Cell[][] = [];
  const columnOf = new Map<Cell[], Cell[]>();
  for (const column of columns.values()) {
    const gaps = column.slice(1).map((c, i) => c.y - column[i].y);
    const line = Math.min(...gaps.filter(g => g > 1));
    column.forEach((c, i) => { if (i && gaps[i - 1] <= Math.min(line * 1.1, 1.9 * Math.max(c.size, column[i - 1].size))) blocks.at(-1)!.push(c); else { blocks.push([c]); columnOf.set(blocks.at(-1)!, column); } });
  }
  const middle = (b: Cell[]) => (b[0].y + b.at(-1)!.y) / 2;
  const done = new Set<Cell[]>();
  for (const tall of blocks.filter(b => b.length > 1 && b.length < 12).sort((a, b) => b.length - a.length)) {
    if (done.has(tall)) continue;
    const [top, bottom] = [tall[0].y, tall.at(-1)!.y];
    for (const b of blocks) {
      if (b === tall || done.has(b) || b.length >= tall.length || Math.abs(middle(b) - middle(tall)) > 1.5) continue;
      // With something else beside the same lines, these are separate rows.
      if (columnOf.get(b)!.some(c => !b.includes(c) && c.y > top - 3 && c.y < bottom + 3)) continue;
      const by = b[0].y - top;
      for (const c of b) c.y -= by;
      done.add(b);
    }
    done.add(tall);
  }
  return blocks.flat();
}

function readingOrder(cells: Cell[], page: number, known: number[], found: number[]): Line[] {
  if (!cells.length) return [];
  const split = findSplit(cells, known);
  if (!split) return rows(levelRows(cells)).map(r => makeLine(page, r));
  found.push(split.edge);
  const [above, left, right, below] = [split.above, split.left, split.right, split.below].map(c => readingOrder(c, page, known, found));
  // Where one side names an endpoint and the other describes it, keep what's level with it together.
  const usual = [...left].sort((a, b) => a.size - b.size)[Math.floor(left.length / 2)].size;
  const bands: { top: number; marker: Line }[] = [];
  for (const marker of [...left, ...right].filter(l => parseMarker(l, 0)).sort((a, b) => a.y - b.y)) {
    const heading = left.find(l => l !== marker && l.size > usual * 1.12 && l.y > marker.y - 80 && l.y < marker.y + 25 && l.y > (bands.at(-1)?.marker.y ?? -1));
    bands.push({ top: Math.min(marker.y, heading?.y ?? marker.y) - 3, marker });
  }
  const inBand = (from: number, to: number, marker?: Line) => {
    const l = left.filter(x => x.y >= from && x.y < to);
    const r = right.filter(x => x.y >= from && x.y < to);
    if (!marker || !r.includes(marker)) return [...l, ...r];
    const lead = l[0] && l[0].size > usual * 1.12 ? l.filter((x, i) => l.slice(0, i + 1).every(y => y.size === l[0].size)) : [];
    const at = r.indexOf(marker);
    const found = parseMarker(marker, 0)!;
    const whole = r.slice(at, wrapped(r, at, found.raw, found.cell).to + 1);
    return [...lead, ...whole, ...l.slice(lead.length), ...r.filter(x => !whole.includes(x))];
  };
  return [
    ...above,
    ...inBand(-Infinity, bands[0]?.top ?? Infinity),
    ...bands.flatMap((b, i) => inBand(b.top, bands[i + 1]?.top ?? Infinity, b.marker)),
    ...below,
  ];
}

// ---- Finding endpoints ----

const METHOD = 'GET|POST|PUT|PATCH|DELETE|DEL|HEAD|OPTIONS';
const PARAM = '\\{\\{?[^{}\\s][^{}]{0,40}\\}?\\}|<[^<>]{1,40}>';
const PATH = `(?:(?:https?:\\/\\/|\\{\\{?[\\w.-]+\\}?\\}|\\[?base[_ ]?url\\]?)(?:${PARAM}|[^\\s\\/{}<>])*)?\\/(?:${PARAM}|[^\\s<>{}])*(?:\\{[^{}\\s]*$)?|https?:\\/\\/[\\w.-]+-$|[a-z][\\w-]*\\/(?:[\\w-]+\\/)*(?:${PARAM})(?:${PARAM}|[^\\s<>{}])*`;
const ONLY_METHOD = new RegExp(`^(?:${METHOD})$`, 'i');
const URL_LABEL = '(?:(?:http |request |resource |full |api )?(?:url|uri|path|endpoint|route)(?: path)?|resource|request)';
const LEAD = `(?:(?:\\d+(?:\\.\\d+)*\\.?|[•▪●○◦*▸▾›>–-])[ \\t]+)?(?:(?:http request|operation|${URL_LABEL})[ \\t]*:?[ \\t]*)?`;
const ON_ONE_LINE = new RegExp(`^(?:([^\\t]{2,90})\\t)?${LEAD}(${METHOD})(?:[ \\t:]+|(?=/))(${PATH})(.*)$`, 'i');
const METHOD_LAST = new RegExp(`^${LEAD}(${PATH})[ \\t]+\\(?(${METHOD})\\)?$`);
const LABELLED_METHOD = new RegExp(`^(?:(?:http |request )?(?:method|verb|type)(?: type)?)[ \\t]*:?[ \\t]*(${METHOD})$`, 'i');
const PATH_ALONE = new RegExp(`^${LEAD}(${PATH})(?:\\t(\\p{Lu}[^\\t]*))?$`, 'iu');
const LEADERS = /(?:\.{4,}|(?:\. ){3,}|…{2,}|_{4,})[ \t.]*\d{0,4}$/;

interface Found { method: string; raw: string; rest: string; before: string; toc: boolean; weak: boolean; cell: Cell }

const cleanMethod = (m: string) => (/^del$/i.test(m) ? 'DELETE' : m.toUpperCase());

function parseMarker(line: Line, pages: number): Found | null {
  const text = tabbed(line);
  if (!text.includes('/')) return null;
  const cellWith = (raw: string) => line.cells.find(c => c.text.includes(raw)) ?? line.cells[0];
  const last = text.match(METHOD_LAST);
  if (last) return { method: last[2], raw: last[1], rest: '', before: '', toc: false, weak: false, cell: cellWith(last[1]) };
  const m = text.match(ON_ONE_LINE);
  if (!m) return null;
  const [, before = '', method, raw, tail] = m;
  const rest = tail.trim();
  const page = tail.match(/(?:\t|\s)(\d{1,4})$/);
  const toc = LEADERS.test(text) || (!!page && Number(page[1]) <= pages && (/\t\d+$/.test(tail) || rest === page[1]));
  if (method !== method.toUpperCase() && (before || (rest && !tail.startsWith('\t')) || /^[A-Z][a-z]+ [^\t]/.test(text) && raw.split('/').length < 3 && !line.cells.some(c => ONLY_METHOD.test(c.text)))) return null;
  const weak = /^HTTP\/\d/.test(rest);
  // “GET /accounts returns…” and “GET /accounts, then…” are sentences.
  if (!toc && !weak && (/[.,;]$/.test(raw) && !/\.\.\.$/.test(raw) || (rest && !tail.startsWith('\t') && !line.cells.some(c => ONLY_METHOD.test(c.text)) && !/^[A-Z(“"'[–—:-]/.test(rest)))) return null;
  return { method, raw, rest: weak ? '' : rest.replace(/^[–—:\-\s]+/, ''), before, toc, weak, cell: cellWith(raw) };
}

/** Every style of parameter becomes {name}, and the host, query and trailing slash go. */
function cleanPath(raw: string): string | null {
  const path = raw
    .replace(/^https?:\/\/[^/]*/i, '').replace(/^(?:\{\{?[\w.-]+\}?\}|\[?base[_ ]?url\]?)(?=\/)/i, '')
    .replace(/\{\?.*$/, '').replace(/[?#].*$/, '')
    .replace(/<(?:\w+:)?([^<>]+)>|\{\{([^{}]+)\}\}/g, (_, a, b) => `{${(a ?? b).trim()}}`)
    .replace(/(^|\/):([A-Za-z_]\w*)/g, '$1{$2}')
    .replace(/\{([\w.-]+):[^{}]*\}/g, '{$1}')
    .replace(/[.,;:)\]]+$/, '').replace(/\/{2,}/g, '/').replace(/\/$/, '');
  if (/\{[^{}]*$/.test(path)) return null;
  const full = path.startsWith('/') ? path : `/${path}`;
  return /[a-z]{2}/i.test(full.replace(/\{[^{}]*\}/g, '')) && full.length <= 300 ? full : null;
}

interface Marker { from: number; to: number; at: number; method: string; path: string; rest: string; row: boolean; toc: boolean; weak: boolean; size: number }

const isTight = (a: Line, b: Line) => a.page === b.page && Math.abs(b.y - a.y) <= 2.1 * Math.max(a.size, b.size);

/** The rest of a path that ran over the end of its line, with how many lines it took. */
function wrapped(lines: Line[], at: number, raw: string, cell: Cell): { raw: string; to: number } {
  let to = at;
  for (let i = at + 1; i <= at + 3 && lines[i]; i++) {
    const [first] = lines[i].cells;
    const text = first.text;
    if (!isTight(lines[to], lines[i]) || Math.abs(first.size - cell.size) > 0.6 || first.font !== cell.font || Math.min(Math.abs(first.x - cell.x), Math.abs(first.x - lines[at].x)) > 40) break;
    if (!/^[\w\-.~%{}<>:$*,=@/?&]+$/.test(text) || ONLY_METHOD.test(text) || /^\d+$/.test(text)) break;
    const open = /\{[^{}]*$|<[^<>]*$/.test(raw);
    if (!(open || /[/_-]$/.test(raw) || (raw.length >= 28 && /^[/?&]/.test(text)) || (raw.length >= 24 && /^[a-z}]/.test(text) && /[/{}]/.test(text)))) break;
    raw += text;
    to = i;
  }
  return { raw, to };
}

function findMarkers(lines: Line[], pages: number): Marker[] {
  const out: Marker[] = [];
  const used = new Set<number>();
  const add = (m: Omit<Marker, 'path' | 'size'>, raw: string, size: number) => {
    const path = cleanPath(raw);
    if (!path) return;
    for (let i = m.from; i <= m.to; i++) used.add(i);
    out.push({ ...m, path, size, method: cleanMethod(m.method) });
  };
  const alone = (i: number) => {
    const l = lines[i];
    if (!l || used.has(i)) return null;
    const m = tabbed(l).match(PATH_ALONE);
    if (!m || /^\/\//.test(m[1])) return null;
    const cell = l.cells.find(c => c.text.includes(m[1])) ?? l.cells[0];
    const { raw, to } = wrapped(lines, i, m[1], cell);
    return cleanPath(raw) ? { raw, to, cell, rest: m[2] ?? '' } : null;
  };
  /** A table cell and the lines it runs on to. */
  const column = (i: number, x: number, text: string) => {
    for (let j = i + 1; lines[j] && isTight(lines[j - 1], lines[j]) && !parseMarker(lines[j], pages); j++) {
      const more = lines[j].cells.find(c => Math.abs(c.x - x) < 2);
      if (!more) break;
      text += ` ${more.text}`;
    }
    return text;
  };
  lines.forEach((l, i) => {
    if (used.has(i)) return;
    const hit = parseMarker(l, pages);
    if (hit) {
      const { raw, to } = hit.toc ? { raw: hit.raw, to: i } : wrapped(lines, i, hit.raw, hit.cell);
      const name = hit.before && column(i, l.x, hit.before.replace(/^[\d.]+\s+/, ''));
      const last = l.cells.at(-1)!;
      const summary = hit.rest && last.text === hit.rest ? column(i, last.x, hit.rest) : hit.rest;
      add({ from: i, to, at: i, method: hit.method, rest: name || summary, row: l.cells.length > 2, toc: hit.toc, weak: hit.weak }, raw, hit.cell.size);
      return;
    }
    const label = tabbed(l).match(LABELLED_METHOD);
    const bare = l.cells.length <= 2 && ONLY_METHOD.test(l.cells[0].text) && !label;
    if (!label && !bare) return;
    const method = label ? label[1] : l.cells[0].text;
    const rest = bare ? l.cells[1]?.text ?? '' : '';
    if (rest && !/^[A-Z]/.test(rest)) return;
    const near = label ? [1, -1, 2, -2, 3, -3, 4] : [1, -1];
    const options = near.map(d => ({ i: i + d, hit: alone(i + d) })).filter(o => o.hit && (label || isTight(l, lines[o.i])));
    if (!options.length) return;
    let pick = options[0];
    const other = options.find(o => o.i < i);
    if (pick.i > i && other && Math.abs(l.y - lines[other.i].y) <= 1.3 * Math.abs(lines[pick.i].y - l.y)) pick = other;
    let { raw, to, rest: summary } = pick.hit!;
    // A badge beside a path on two lines sits halfway between them.
    if (bare && pick.i === i - 1) {
      const more = wrapped([lines[pick.i], ...lines.slice(i + 1, i + 3)], 0, raw, pick.hit!.cell);
      if (more.to) { raw = more.raw; to = i + more.to; summary = [summary, ...lines.slice(i + 1, to + 1).map(x => x.cells[1]?.text ?? '')].join(' ').trim(); }
    }
    add({ from: Math.min(i, pick.i), to: Math.max(i, to), at: Math.min(i, pick.i), method, rest: rest || summary, row: false, toc: false, weak: false }, raw, pick.hit!.cell.size);
  });
  // Most entries on a contents page end in a page number, but one that runs over a line may not.
  const contents = new Set<number>();
  for (const page of new Set(lines.map(l => l.page))) {
    const own = lines.filter(l => l.page === page);
    const toc = own.filter(l => LEADERS.test(tabbed(l)) || (l.cells.length > 1 && /^\d{1,4}$/.test(l.cells.at(-1)!.text) && Number(l.cells.at(-1)!.text) <= pages && Number(l.cells.at(-1)!.text) >= page));
    if (toc.length >= 3 && toc.length >= own.length * 0.4) contents.add(page);
  }
  return out.filter(m => !m.toc && !contents.has(lines[m.at].page)).sort((a, b) => a.at - b.at);
}

const COMMON_PREFIX = /^(?:api|apis|rest|v\d+(?:\.\d+)*|\d{4}-\d{2}-\d{2}|public|private|internal|external|gateway|services?|svc|prod|live|uat|sit|qa|test|staging|sandbox|beta|bff|proxy)$/i;
const segments = (path: string) => path.split('/').filter(Boolean);
const isParam = (s: string) => /\{[^{}]*\}/.test(s);
const looksLikeId = (s: string) => /\d/.test(s) && !/^v\d/.test(s);
const key = (m: { method: string; path: string }) => `${m.method} ${m.path.replace(/\{[^{}]*\}/g, '{}').toLowerCase()}`;

/** Whether a line further down is an example of an endpoint that's already documented. */
function isExample(op: Marker, m: Marker, base: Set<string>, anyMethod = false): boolean {
  if (op.method !== m.method && !anyMethod) return false;
  const [a, b] = [segments(op.path), segments(m.path)];
  const [long, short] = a.length >= b.length ? [a, b] : [b, a];
  if (!long.slice(0, long.length - short.length).every(s => /^(?:apis?|rest|v\d+(?:\.\d+)*)$/i.test(s) || base.has(s))) return false;
  const [x, y] = [a.slice(-short.length), b.slice(-short.length)];
  return x.every((s, i) => s.toLowerCase() === y[i].toLowerCase() || (isParam(s) && (isParam(y[i]) || looksLikeId(y[i]))));
}

// ---- Reading each section ----

const PLAIN_WORDS = new Set('http path query url uri request requests response responses header headers body example examples sample samples error errors status statuses success successful code codes parameter parameters param params returns return description overview summary note notes remarks security authorisation authorization authentication permissions permission scope scopes schema schemas links callbacks server servers attributes fields field table see also related and or of type types payload details media content json value values model default method endpoint endpoints name required curl usage possible the optional input output arguments result results common format'.split(' '));
/** “Responses”, “Path parameters” and so on say which part of a section this is, not what the endpoint does. */
const isPartHeading = (s: string) => { const words = s.toLowerCase().replace(/^[\d.]+\s+/, '').match(/[a-z]+/g); return !words || words.every(w => PLAIN_WORDS.has(w)); };
const isCode = (s: string) => /^(?:[{}[\]"']|curl\b|HTTP\/\d|-H\b|--\w)|[{[]$|":\s/.test(s);

const CODE = /^[^\w"'{[(]*(?:(?:http(?: status)?(?: code)?|response(?: code)?|status(?: code)?|error(?: code)?|code)[ :]+)?([2-5]\d\d)(?![\w%]|[.,/-]\d)(\s*[-–—:.)]\s*|\s+|$)(.*)$/i;
const STOP = /^(?:media type|example value|schema|content\b|response (?:body|headers|schema)|no links|links|headers|controls accept|content type|application\/|name\b.*description)/i;

function codeIn(line: Line, inResponses: boolean): { code: number; text: string; cells: Cell[] } | null {
  const labelled = line.cells.length > 1 && /\b(?:respon|error|status|success)/i.test(line.cells[0].text) && /^(?:status )?code[: ]/i.test(line.cells[1].text);
  const cells = line.cells.slice(labelled ? 1 : 0);
  const [first, second] = cells;
  const m = first.text.match(CODE);
  if (!m || !(m[1] in STATUS_CODES)) return null;
  const text = m[3].trim();
  if (text && !/^[A-Z(“"'<`]/.test(text) && !/[-–—:]/.test(m[2])) return null;
  if (/^(?:GBP|USD|EUR)\b/.test(text)) return null;
  if (!text && !second && !inResponses && !/[a-z]/i.test(first.text)) return null;
  return { code: Number(m[1]), text, cells };
}

function findStatuses(lines: Line[]): { code: number; text: string }[] {
  let inResponses = false;
  const hits = lines.flatMap((l, i) => {
    const hit = codeIn(l, inResponses);
    if (/\b(?:respon|status|error|return|codes?\b)/i.test(flat(l))) inResponses = true;
    return hit ? [{ ...hit, i, line: l }] : [];
  });
  const found = new Map<number, string>();
  const note = (code: number, text: string) => { if (!found.get(code)) found.set(code, text.length > MAX_STATUS ? `${text.slice(0, MAX_STATUS - 1).trimEnd()}…` : text); };
  const near = (a: Line, b: Line, most = 1.9) => (a.page === b.page ? Math.abs(b.y - a.y) : 0) <= most * Math.max(a.size, b.size);
  const belongs = (hit: typeof hits[number], l: Line) => {
    const text = flat(l);
    if (STOP.test(text) || isCode(text)) return false;
    const [first, second] = hit.cells;
    return l.x >= (second ? second.x - 3 : hit.text ? first.x + 3 : first.x1 + 3) || (!!second && !!hit.text && l.x > first.x - 1 && l.cells[0].text.length <= 20 && !isPartHeading(l.cells[0].text.replace(/^request$/i, 'x')));
  };
  hits.forEach((hit, n) => {
    const next = hits[n + 1]?.i ?? lines.length;
    let to = hit.i;
    while (to + 1 < next && belongs(hit, lines[to + 1]) && near(lines[to], lines[to + 1])) to++;
    const columns = hit.cells.slice(1).map(c => ({ x: c.x, text: '' }));
    let own = hit.text;
    for (const l of lines.slice(hit.i, to + 1)) for (const c of l === hit.line ? hit.cells.slice(1) : l.cells) {
      const column = columns.findLast(k => k.x <= c.x + 3);
      if (column) column.text = `${column.text} ${c.text}`.trim(); else own = `${own} ${c.text}`.trim();
    }
    let text = [own, ...columns.map(c => c.text)].filter(t => t && !/^(?:no links|-|–|—|n\/a)$/i.test(t)).join(' – ');
    const after = lines[to + 1];
    if (to === hit.i && after && to + 1 < next && near(hit.line, after, text ? 1.9 : 3) && !isCode(flat(after)) && !STOP.test(flat(after))) {
      // A description under its code, or one that runs on without an indent.
      if (!text && after.cells.length === 1 && !isPartHeading(flat(after)) && after.size <= hit.line.size * 1.15) text = flat(after);
      else if (hit.text && hit.cells.length === 1 && Math.abs(after.x - hit.line.x) < 3 && /^[a-z]/.test(flat(after)) && !/[.]$/.test(text)) text += ` ${flat(after)}`;
    }
    note(hit.code, text);
  });

  const all = lines.map(l => (isPartHeading(flat(l)) ? `${flat(l)}.` : flat(l))).join(' ');
  for (const m of all.matchAll(/(?:^|[.:;] |\s)((?:[A-Z][^.;{}"]{0,160}?\b)?(?:returns?|responds? with|fails with|gives|receives?|status(?: code)?|http)(?: an?| the)?(?: http)?(?: status)?(?: code)? ([2-5]\d\d)\b[^.;{}"]{0,200}[.;]?)/gi)) if (m[2] in STATUS_CODES && !found.has(Number(m[2]))) note(Number(m[2]), m[1].trim());
  for (const m of all.matchAll(/HTTP\/[\d.]+ ([2-5]\d\d)(?: ([A-Z][A-Za-z ]{1,30}?)(?= [A-Z][\w-]+:| ?[{[]|$))?/g)) if (m[1] in STATUS_CODES && !found.has(Number(m[1]))) note(Number(m[1]), m[2] ?? '');
  const listed = all.match(/\b(?:response|status|error|return)s? codes?:? ((?:[2-5]\d\d(?:, | and | or |\/| )?){2,})/i);
  for (const code of listed?.[1].match(/\d{3}/g) ?? []) if (code in STATUS_CODES && !found.has(Number(code))) note(Number(code), '');
  return [...found].map(([code, text]) => ({ code, text })).sort((a, b) => a.code - b.code);
}

function sectionText(lines: Line[]): string {
  let out = '';
  const json = (l: Line | undefined) => !!l && /^["{}[\]]/.test(flat(l));
  let left = 0;
  for (const [i, l] of lines.entries()) {
    const text = l.cells.map(c => c.text).join('   ');
    const prev = lines[i - 1];
    if (prev) out += prev.page === l.page && l.y - prev.y > 2 * Math.max(l.size, prev.size) ? '\n\n' : '\n';
    // Indents matter in JSON.
    if (json(l)) {
      if (!json(prev)) { left = l.x; for (let k = i; json(lines[k]); k++) left = Math.min(left, lines[k].x); }
      out += ' '.repeat(Math.min(24, Math.round((l.x - left) / (l.size * 0.6))));
    }
    out += text;
    if (out.length > MAX_SECTION) return `${out.slice(0, MAX_SECTION - 1).trimEnd()}…`;
  }
  return out;
}

const mostly = (lines: Line[], of: (l: Line) => string) => {
  const tally = new Map<string, number>();
  for (const l of lines) tally.set(of(l), (tally.get(of(l)) ?? 0) + flat(l).length);
  return [...tally].sort((a, b) => b[1] - a[1])[0]?.[0];
};
const clip = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function analyse(lines: Line[], pages: number): ApiOperation[] {
  const prose = lines.filter(l => l.cells.length === 1 && l.cells[0].text.split(' ').length > 5 && !isCode(l.cells[0].text));
  const usual = prose.length > 5 ? prose : lines;
  const body = Number(mostly(usual, l => l.size.toFixed(1)));
  const bodyFont = mostly(usual, l => l.font);
  const isBig = (l: Line) => l.size > body * 1.1 && flat(l).length <= 120;
  const isHeading = (l: Line) => {
    const text = flat(l);
    // Only a number before it, or a small label such as “Deprecated” after it.
    const [first, second, third] = l.cells;
    if (third || (second && !/^[\d.]+$/.test(first.text) && second.size > first.size * 0.85) || text.length > 100 || /[.,;:]$/.test(text) || isCode(text) || codeIn(l, true)) return false;
    return isBig(l) || /^\d+(?:\.\d+)+\.?\s+\p{L}/u.test(text) || (l.font !== bodyFont && l.size > body * 0.95 && /^[\p{Lu}\d]/u.test(text));
  };

  const base = new Set(lines.filter(l => /\b(?:base|server|host|root)\b/i.test(flat(l))).flatMap(l => segments(flat(l).match(/https?:\/\/[^\s/]+(\/[\w./-]+)/)?.[1] ?? '')));
  let markers = findMarkers(lines, pages);
  // An example request is only worth keeping when nothing else describes that endpoint.
  const strong = markers.filter(m => !m.weak);
  markers = markers.filter(m => {
    if (!m.weak && !segments(m.path).some(looksLikeId)) return true;
    if (strong.some(s => s !== m && s.path !== m.path && isExample(s, m, base))) return false;
    // A sample can also be wrong about the method of the endpoint it sits under.
    const above = strong.findLast(s => s.at < m.at && !segments(s.path).some(looksLikeId));
    if (above && above.path !== m.path && isExample(above, m, base, true)) return false;
    return !m.weak || !strong.length || (m.path.includes('{') && !strong.some(s => isExample(s, m, base)));
  });
  // So is the same endpoint with a base path in front.
  markers = markers.filter(m => !markers.some(o => segments(o.path).length < segments(m.path).length && isExample(o, m, base)));
  markers = markers.filter((m, i) => { const prev = markers.slice(0, i).findLast(p => p.at < m.at); return !prev || !isExample(prev, m, base) || (key(prev) !== key(m) && m.at - prev.to < 4); });

  /** The heading above an endpoint, looking no further than the one before it. */
  const headingFor = (i: number): number | null => {
    const m = markers[i];
    const stop = Math.max(markers[i - 1] ? markers[i - 1].to + 1 : 0, m.from - 14);
    for (let j = m.from - 1; j >= stop; j--) {
      const text = flat(lines[j]);
      if (isCode(text) || codeIn(lines[j], false) || LEADERS.test(tabbed(lines[j]))) break;
      if (!isHeading(lines[j])) continue;
      if (isPartHeading(text)) { if (/respon|error|example|sample|status/i.test(text)) break; continue; }
      if (isBig(lines[j]) || /^\d+\.\d/.test(text) || m.from - j <= 4) return j;
    }
    return null;
  };
  const score = (i: number) => Math.min(20, (markers[i + 1]?.from ?? lines.length) - markers[i].to) + (headingFor(i) !== null ? 8 : 0) + (markers[i].size > body * 1.1 ? 5 : 0);
  const best = new Map<string, { marker: Marker; score: number }>();
  markers.forEach((marker, i) => { const n = score(i); if (n > (best.get(key(marker))?.score ?? -1)) best.set(key(marker), { marker, score: n }); });
  const isKept = (m: Marker) => best.get(key(m))!.marker === m;
  // A list of endpoints ends a section. A mention of another endpoint doesn't.
  markers = markers.filter((m, i) => isKept(m) || [i - 2, i - 1, i].some(k => k >= 0 && k + 2 < markers.length && markers[k + 2].from - markers[k].to <= 6));
  const headings = markers.map((_, i) => headingFor(i));
  // When there's a larger heading before each endpoint, however far up, that's where its section starts.
  const above = markers.map((m, i) => {
    const from = markers[i - 1] ? markers[i - 1].to + 1 : 0;
    const least = Math.max(m.size, body, headings[i] === null ? 0 : lines[headings[i]].size) + 0.5;
    return lines.slice(from, m.from).flatMap((l, k) => (l.size >= least && isBig(l) && isHeading(l) && !isPartHeading(flat(l)) ? [{ at: from + k, size: l.size.toFixed(1) }] : []));
  });
  const level = markers.length > 2 && above[1].map(h => h.size).find(size => {
    const counts = above.map(a => a.filter(h => h.size === size).length);
    return !counts.includes(0) && counts.slice(1).filter(n => n === 1).length >= counts.length / 2;
  });
  if (level) above.forEach((a, i) => { headings[i] = a.findLast(h => h.size === level)!.at; });
  const kept = markers.map((_, i) => i).filter(i => isKept(markers[i]));
  // Headings over a few endpoints name a group. Headings over most of them say what each one does.
  const headed = kept.filter(i => headings[i] !== null).length > kept.length / 2;

  return kept.map(i => {
    const m = markers[i];
    const heading = headings[i];
    const own = headed ? heading : null;
    const start = own ?? m.from;
    // Two or three endpoints listed together share what follows.
    let last = i;
    while (last < i + 2 && !m.row && markers[last + 1] && headings[last + 1] === null && markers[last + 1].from === markers[last].to + 1) last++;
    if (last > i && markers[last + 1] && headings[last + 1] === null && markers[last + 1].from - markers[last].to < 4) last = i;
    let end = headings[last + 1] ?? markers[last + 1]?.from ?? lines.length;
    // A row in a table of endpoints ends with the table.
    if (m.row && [markers[i - 1], markers[i + 1]].some(o => o && Math.abs(o.from - m.from) <= 6)) { const after = lines.slice(m.to + 1, end).findIndex((l, k) => isHeading(l) || !isTight(lines[m.to + k], l)); if (after >= 0) end = m.to + 1 + after; }
    while (end - 1 > m.to && isHeading(lines[end - 1]) && !isPartHeading(flat(lines[end - 1])) && isBig(lines[end - 1])) end--;
    const size = own !== null && isBig(lines[own]) ? lines[own].size * 0.99 : m.size > body * 1.1 ? m.size * 1.05 : body * 1.35;
    const sibling = lines.slice(m.to + 1, end).findIndex(l => l.size >= size && isHeading(l) && !isPartHeading(flat(l)) && !parseMarker(l, pages));
    // The first heading after an endpoint can be its own title.
    if (sibling > 0 || (sibling === 0 && own !== null)) end = m.to + 1 + sibling;

    const section = lines.slice(start, end);
    const after = lines.slice(m.to + 1, Math.min(end, m.to + 12));
    const labelled = lines.slice(start, Math.min(end, m.to + 12)).map(l => tabbed(l).match(/^(?:summary|name|title|operation|description|purpose)[ :]*(?:\t|: )\s*(\p{Lu}[^\t]{3,})$/iu)?.[1]).find(t => t && !isPartHeading(t));
    const next = after.find(l => !isPartHeading(flat(l)) && !isCode(flat(l)));
    const summary = next && next.cells.length === 1 && after.indexOf(next) < 3 && /^\p{Lu}/u.test(flat(next)) && !codeIn(next, true) ? flat(next) : null;
    const long = summary && !/[.!?]$/.test(summary) ? `${summary} ${flat(after[after.indexOf(next!) + 1] ?? next!)}` : summary;
    const sentence = summary && (isHeading(next!) ? summary : long!.match(/^.+?[.!?](?=\s|$)/)?.[0].replace(/\.$/, '') ?? summary);
    const title = m.rest.split('\t')[0] || (own !== null ? lines[own].cells.filter(c => c.size > lines[own].size * 0.85).map(c => c.text).join(' ').replace(/^\d+(?:\.\d+)*\.?\s+/, '') : null) || labelled || sentence || `${m.method} ${m.path}`;
    return { id: `${m.method} ${m.path}`, method: m.method, path: m.path, title: clip(title), page: lines[m.at].page, text: sectionText(section), statuses: findStatuses([...lines.slice(start, m.from), ...lines.slice(m.to + 1, end)]) };
  });
}

// ---- Opening the file ----

async function read(bytes: Uint8Array): Promise<ApiDoc> {
  const { getDocumentProxy } = await import('unpdf');
  // No addresses are given for fonts or character maps, so there's nothing to fetch. This build has no way to run a PDF's scripts.
  const doc = await getDocumentProxy(bytes, { verbosity: 0, useSystemFonts: false, disableFontFace: true, enableXfa: false, useWorkerFetch: false, isOffscreenCanvasSupported: false, maxImageSize: 1 }).catch((e: Error) => {
    if (e.name === 'PasswordException') throw new ApiDocError('This PDF is password protected. Open it, save a copy without a password, then add the copy.');
    throw new ApiDocError('This PDF is damaged and can’t be read. Open it to check it, then export or download it again.');
  });
  const warnings: string[] = [];
  const count = Math.min(doc.numPages, MAX_PAGES);
  const pages: Page[] = [];
  const failed: number[] = [];
  let chars = 0;
  let empty = 0;
  let cut = 0;
  for (let n = 1; n <= count; n++) {
    const pieces: Cell[] = [];
    let height = 0;
    try {
      const page = await doc.getPage(n);
      const view = page.getViewport({ scale: 1 });
      height = view.height;
      const [a, b, c, d, e, f] = view.transform as number[];
      let size = 0;
      for (const item of (await page.getTextContent()).items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const t = item.transform as number[];
        const [dx, dy] = [a * t[0] + c * t[1], b * t[0] + d * t[1]];
        // Sideways text is a watermark or a note in the margin.
        if (Math.abs(dy) > 0.1 * Math.abs(dx) || dx <= 0) continue;
        const text = item.str.normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '').replace(/[\u0000-\u001f]/g, ' ');
        if ((size += text.length) > MAX_PAGE_CHARS) { cut++; break; }
        const lead = item.str.length - item.str.trimStart().length;
        const x = a * t[4] + c * t[5] + e + (item.width * lead) / item.str.length;
        pieces.push({ x, x1: a * t[4] + c * t[5] + e + item.width, y: b * t[4] + d * t[5] + f, size: Math.hypot(t[2], t[3]) || 10, font: item.fontName, text });
      }
      chars += size;
      page.cleanup();
    } catch { failed.push(n); }
    if (!pieces.length) empty++;
    pages.push({ cells: join(pieces), height });
    if (chars > MAX_CHARS) break;
  }
  const info = await doc.getMetadata().then(m => (m.info as { Title?: unknown }).Title, () => null);
  const total = doc.numPages;
  await doc.loadingTask.destroy();
  if (failed.length === pages.length) throw new ApiDocError('This PDF is damaged and none of its pages can be read. Export or download it again.');
  if (pages.reduce((sum, p) => sum + p.cells.reduce((s, c) => s + c.text.length, 0), 0) < 20) throw new ApiDocError('There’s no text in this PDF, so its pages are probably scanned pictures. Export it from where the documentation was written, or run text recognition (OCR) on it first.');
  if (pages.length < total) warnings.push(`This PDF is very long, so only the first ${pages.length.toLocaleString('en')} of its ${total.toLocaleString('en')} pages were read. Split it up to add the rest.`);
  if (failed.length) warnings.push(`${failed.length === 1 ? `Page ${failed[0]}` : `${failed.length} pages (${failed.slice(0, 5).join(', ')}${failed.length > 5 ? '…' : ''})`} couldn’t be read and ${failed.length === 1 ? 'was' : 'were'} left out.`);
  if (cut) warnings.push(`${cut === 1 ? 'One page has' : `${cut} pages have`} too much text to read in full, so some is missing.`);
  if (empty - failed.length > pages.length / 3) warnings.push(`${empty - failed.length} of ${pages.length} pages have no text. If they’re scanned pictures, run text recognition (OCR) on the PDF and add it again.`);

  dropMargins(pages);
  // Columns found on one page are likely on the others, even where there's less to go on.
  const edges: number[] = [];
  pages.forEach((p, i) => readingOrder(p.cells, i + 1, [], edges));
  const lines = pages.flatMap((p, i) => readingOrder(p.cells, i + 1, edges, []));
  const operations = analyse(lines, total);
  if (!operations.length) warnings.push('No endpoints were found. Proscenium looks for a method and a path together, such as “GET /accounts/{id}”.');
  const first = lines.filter(l => l.page === 1);
  const biggest = first.length ? first.reduce((x, y) => (y.size > x.size * 1.01 ? y : x)) : null;
  const named = typeof info === 'string' && info.trim() && !/^untitled|^microsoft word|^(?:about|file|https?):|\.\w{2,4}$/i.test(info.trim()) ? info.trim() : null;
  return { title: clip(named ?? (biggest && !/^\d/.test(flat(biggest)) && !parseMarker(biggest, total) ? flat(biggest) : ''), 160) || null, pages: total, operations, warnings };
}

/** Finds the endpoints in a PDF of API documentation. Everything happens on this computer. */
export async function readApiPdf(bytes: Uint8Array): Promise<ApiDoc> {
  if (!Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024)).includes('%PDF-')) throw new ApiDocError('That isn’t a PDF. Choose a file that ends in .pdf, or save the documentation as a PDF first.');
  if (bytes.byteLength > MAX_BYTES) throw new ApiDocError('This PDF is over 100 MB, which is too big to read. Split it up, or export it without pictures.');
  // A PDF can be made to run for ever or use all the memory, so it's read where it can be stopped.
  const worker = new Worker(new URL(import.meta.url), { workerData: { apiPdf: new Uint8Array(bytes) }, env: {}, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 1024 } });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise((resolve, reject) => {
      const tooMuch = () => reject(new ApiDocError('This PDF is too big or complicated to read. Split it up, or export just the pages about the API.'));
      const [began, used] = [Date.now(), process.memoryUsage.rss()];
      // A worker's own limits don't count the buffers that a small file can unpack into.
      timer = setInterval(() => { if (Date.now() - began > MAX_MS || process.memoryUsage.rss() - used > MAX_MEMORY) tooMuch(); }, 200);
      worker.once('message', (m: { doc: ApiDoc } | { problem: string }) => ('doc' in m ? resolve(m.doc) : reject(new ApiDocError(m.problem))));
      worker.once('error', (e: NodeJS.ErrnoException) => (e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? tooMuch() : reject(new ApiDocError('This PDF couldn’t be read. Export or download it again, then add the new copy.'))));
      worker.once('exit', () => reject(new ApiDocError('This PDF couldn’t be read. Export or download it again, then add the new copy.')));
    });
  } finally {
    clearInterval(timer);
    await worker.terminate();
  }
}

// ---- Matching a request ----

function urlSegments(url: string): string[] {
  let path = url.trim().replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, '').replace(/[?#].*$/, '');
  if (!path.startsWith('/') && /^[\w-]+(?:\.[\w-]+)+(?::\d+)?(?:\/|$)|^localhost\b/.test(path)) path = path.replace(/^[^/]*/, '');
  return segments(path).map(s => { try { return decodeURIComponent(s); } catch { return s; } });
}

function segmentFits(pattern: string, actual: string): 'exact' | 'param' | null {
  if (pattern.toLowerCase() === actual.toLowerCase()) return isParam(pattern) ? 'param' : 'exact';
  if (!isParam(pattern)) return null;
  const re = pattern.split(/\{[^{}]*\}/).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+');
  return new RegExp(`^${re}$`, 'i').test(actual) ? 'param' : null;
}

/** The documented endpoint a request went to, or null when none fits or more than one fits equally well. */
export function findOperation<T extends Pick<ApiOperation, 'method' | 'path'>>(operations: T[], method: string | null, url: string): T | null {
  const actual = urlSegments(url);
  let best: { op: T; rank: number[] } | null = null;
  let tied = false;
  for (const op of operations) {
    if (method && op.method.toUpperCase() !== method.trim().toUpperCase()) continue;
    const wanted = segments(cleanPath(op.path) ?? '');
    const size = Math.min(wanted.length, actual.length);
    if (!size) continue;
    const extra = [...wanted.slice(0, -size), ...actual.slice(0, -size)];
    const fits = wanted.slice(-size).map((s, i) => segmentFits(s, actual.slice(-size)[i]));
    if (fits.includes(null)) continue;
    const named = wanted.slice(-size).filter((s, i) => fits[i] === 'exact' && !COMMON_PREFIX.test(s)).length;
    if (!named || extra.length > 5) continue;
    // “/isa/transfers” isn't “/transfers”, but “/platform/v1/transfers” is likely to be.
    if (extra.length && (wanted.slice(0, -size).some(isParam) || (!COMMON_PREFIX.test(extra.at(-1)!) && named < 2))) continue;
    const exact = fits.filter(f => f === 'exact').length;
    const rank = [exact, size, -extra.length, ...fits.map((f, i) => (f === 'exact' ? 2 : /^\{[^{}]*\}$/.test(wanted.slice(-size)[i]) ? 0 : 1))];
    const order = best ? rank.map((r, i) => r - (best!.rank[i] ?? 0)).find(d => d) ?? 0 : 1;
    if (order > 0) { best = { op, rank }; tied = false; }
    else if (!order && key(best!.op) !== key(op)) tied = true;
  }
  return best && !tied ? best.op : null;
}

const job = isMainThread ? null : (workerData as { apiPdf?: Uint8Array } | null)?.apiPdf;
if (job) {
  globalThis.fetch = () => Promise.reject(new Error('Nothing is fetched while reading a PDF.'));
  read(job).then(doc => parentPort!.postMessage({ doc }), (e: Error) => parentPort!.postMessage({ problem: e instanceof ApiDocError ? e.message : 'This PDF couldn’t be read. Export or download it again, then add the new copy.' }));
}
