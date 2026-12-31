import { DatadogError, isTag, withSearchTags, type Datadog } from './datadog.ts';
import { normalise, redact, stripAnsi } from './text.ts';
import type { Hunt, HuntRange, ServiceTrouble, TagChoice, TroubleDetail } from '../shared/types.ts';

export type HuntTime = { range: HuntRange } | { from: number; to: number };
const LENGTH: Record<HuntRange, number> = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000 };
const PIECES = 24, MOST_SERVICES = 100, KEEP = 110_000, READ = { logs: 500, traces: 200 };
const FAILED = { logs: 'status:(error OR critical OR alert OR emergency)', traces: 'status:error' };
type Kind = keyof typeof FAILED;
interface Bucket { by?: Record<string, unknown>; computes?: Record<string, unknown>; compute?: Record<string, unknown> }
type Counted = { name: string; points: [at: number, n: number][] }[];
interface Monitor { id: number; name: string; status: string; tags?: string[]; scopes?: string[]; query?: string }

const text = (v: unknown) => (typeof v === 'string' ? v : '');
const iso = (ms: number) => new Date(ms).toISOString();

/** Whether there's more going wrong than before. Small wobbles don't count. */
export function changeOf(now: number, before: number | null): ServiceTrouble['change'] {
  if (before === null) return null;
  if (!before) return now ? 'new' : 'same';
  return now >= before * 1.5 && now - before >= 5 ? 'up' : now <= before * 0.5 ? 'down' : 'same';
}

/** One line that says what went wrong, with logins hidden. Many services log JSON, so its message is taken out. */
export function firstLine(raw: string): string {
  let said = raw.trim();
  if (said.startsWith('{')) try {
    const o = JSON.parse(said) as Record<string, unknown>;
    said = [o.message, o.msg, (o.error as Record<string, unknown> | null)?.message, o.error].map(text).find(Boolean) ?? said;
  } catch { /* only looks like JSON */ }
  const line = redact(stripAnsi(said)).split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

export function groupMessages(seen: { text: string; at: number; from: Kind }[]): TroubleDetail['messages'] {
  const groups = new Map<string, TroubleDetail['messages'][number]>();
  for (const s of seen) {
    const line = firstLine(s.text);
    if (!line) continue;
    const key = `${s.from}|${normalise(line).toLowerCase()}`, group = groups.get(key);
    if (!group) groups.set(key, { text: line, count: 1, last: s.at, from: s.from });
    else { group.count++; if (s.at > group.last) { group.last = s.at; group.text = line; } }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.last - a.last);
}

/** Every service and environment a monitor says it's about, in lower case. */
export function monitorTags(m: Monitor) {
  const said = [...(m.tags ?? []), ...(m.scopes ?? []).flatMap(s => s.split(',')), ...(m.query?.match(/\b(?:service|env):[^\s,{}()"]+/g) ?? [])].map(t => t.trim().toLowerCase());
  const of = (name: string) => [...new Set(said.filter(t => t.startsWith(`${name}:`)).map(t => t.slice(name.length + 1)).filter(v => v && !/[*$]/.test(v)))];
  return { services: of('service'), envs: of('env') };
}

export class Hunter {
  private readonly dd: Datadog;
  private cache = new Map<string, { until: number; found: Promise<unknown> }>();
  constructor(dd: Datadog) { this.dd = dd; }

  /** Kept for about two minutes, so open tabs and tiles share an answer and don't use up the rate limit. */
  private kept<T>(key: string, fresh: boolean, find: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && !fresh && hit.until > Date.now()) return hit.found as Promise<T>;
    if (this.cache.size > 60) this.cache.clear();
    const found = find(), mine = { until: Date.now() + KEEP, found };
    this.cache.set(key, mine);
    found.catch(() => { mine.until = 0; });
    return found;
  }

  private times(time: HuntTime) {
    if (!('range' in time)) return { ...time, live: false };
    const to = Date.now();
    return { from: to - LENGTH[time.range], to, live: true };
  }

  /** Counts failures by some facet, most first. Logs and traces take the same question, but wrap it and answer it differently. */
  private async count(kind: Kind, query: string, facet: string, from: number, to: number, limit: number, pieces: number | null): Promise<Counted> {
    const compute = [{ aggregation: 'count', ...(pieces ? { type: 'timeseries', interval: `${Math.max(1, Math.ceil((to - from) / pieces / 1000))}s` } : { type: 'total' }) }];
    // Without a sort, groups come in alphabetical order, and the limit could leave out the worst.
    const ask = { compute, filter: { query, from: iso(from), to: iso(to) }, group_by: [{ facet, limit, sort: { type: 'measure', aggregation: 'count', order: 'desc' } }] };
    const buckets = kind === 'logs'
      ? (await this.dd.call<{ data?: { buckets?: Bucket[] } }>('/api/v2/logs/analytics/aggregate', 'logs_read_data', ask)).data?.buckets ?? []
      : ((await this.dd.call<{ data?: { attributes?: Bucket }[] }>('/api/v2/spans/analytics/aggregate', 'apm_read', { data: { type: 'aggregate_request', attributes: ask } })).data ?? []).map(d => d.attributes ?? {});
    return buckets.flatMap(b => {
      const name = text(b.by?.[facet]), value = Object.values(b.computes ?? b.compute ?? {})[0];
      if (!name) return [];
      const points = Array.isArray(value) ? (value as { time: string; value: number }[]).map((p): [number, number] => [Date.parse(p.time), Number(p.value) || 0]) : [[from, Number(value) || 0] as [number, number]];
      return [{ name, points }];
    });
  }

  private async monitors(): Promise<{ list: Monitor[]; more: number }> {
    const { monitors = [], metadata } = await this.dd.call<{ monitors?: Monitor[]; metadata?: { total_count?: number } }>(`/api/v1/monitor/search?${new URLSearchParams({ query: 'status:(alert OR warn)', per_page: '200' })}`, 'monitors_read');
    return { list: monitors.filter(m => m.status === 'Alert' || m.status === 'Warn'), more: Math.max(0, (metadata?.total_count ?? 0) - monitors.length) };
  }

  look(choice: TagChoice, time: HuntTime, fresh = false): Promise<Hunt> {
    return this.kept(JSON.stringify(['look', choice, time]), fresh, () => this.search(choice, time));
  }

  private async search(choice: TagChoice, time: HuntTime): Promise<Hunt> {
    const { from, to, live } = this.times(time), length = to - from;
    const ask = (kind: Kind, start: number, end: number, pieces: number | null) => this.count(kind, withSearchTags(FAILED[kind], choice), 'service', start, end, MOST_SERVICES, pieces);
    const settled = await Promise.allSettled([
      ask('logs', from, to, PIECES), ask('logs', from - length, from, null), ask('traces', from, to, PIECES), ask('traces', from - length, from, null),
      // Monitors only say how things are now, which is no help with a run that's over.
      live ? this.monitors() : Promise.resolve({ list: [], more: 0 }),
      choice.services.length ? this.dd.tags() : Promise.resolve(null),
    ] as const);
    const problems = new Set<string>();
    const [logs, logsBefore, traces, tracesBefore, monitors, known] = settled.map(r => {
      if (r.status === 'fulfilled') return r.value;
      if (!(r.reason instanceof DatadogError)) throw r.reason;
      problems.add(r.reason.message);
      return null;
    }) as unknown as [Counted | null, Counted | null, Counted | null, Counted | null, { list: Monitor[]; more: number } | null, Awaited<ReturnType<Datadog['tags']>> | null];
    if (logs === null && traces === null && (!live || monitors === null)) throw new DatadogError([...problems].join(' '));

    const services = new Map<string, ServiceTrouble>(), chosen = new Map(choice.services.map(s => [s.toLowerCase(), s]));
    /** Capitals can differ between logs, traces and monitors. */
    const service = (name: string) => {
      const key = name.toLowerCase();
      let s = services.get(key);
      if (!s) services.set(key, s = { name: chosen.get(key) ?? name, logs: logs && 0, logsBefore: logsBefore && 0, traces: traces && 0, tracesBefore: tracesBefore && 0, cells: new Array(PIECES).fill(0), change: null, monitors: [] });
      return s;
    };
    for (const [list, field] of [[logs, 'logs'], [traces, 'traces']] as const) for (const { name, points } of list ?? []) {
      const s = service(name);
      for (const [at, n] of points) {
        s[field] = (s[field] ?? 0) + n;
        s.cells[Math.min(PIECES - 1, Math.max(0, Math.floor(((at - from) / length) * PIECES)))] += n;
      }
    }
    // Only the services with failures now matter here.
    for (const [list, field] of [[logsBefore, 'logsBefore'], [tracesBefore, 'tracesBefore']] as const) for (const { name, points } of list ?? []) {
      const s = services.get(name.toLowerCase());
      if (s) s[field] = (s[field] ?? 0) + points.reduce((n, p) => n + p[1], 0);
    }
    for (const m of monitors?.list ?? []) {
      const tags = monitorTags(m);
      if (choice.env && tags.envs.length && !tags.envs.includes(choice.env.toLowerCase())) continue;
      for (const name of tags.services) if (!chosen.size || chosen.has(name)) service(name).monitors.push({ id: m.id, name: m.name, alert: m.status === 'Alert', url: `${this.dd.web}/monitors/${m.id}` });
    }
    if (monitors?.more) problems.add(`Datadog has ${monitors.more} more alerting monitors than Proscenium looks at, so some may be missing.`);
    if (!chosen.size && [logs, traces].some(l => (l?.length ?? 0) >= MOST_SERVICES)) problems.add(`Only the ${MOST_SERVICES} services with the most errors are shown. Choose services to look at others.`);

    const now = (s: ServiceTrouble) => (s.logs ?? 0) + (s.traces ?? 0);
    for (const s of services.values()) {
      // Compare like with like: whatever couldn't be checked before, or now, is left out of both.
      const pairs = ([[s.logs, s.logsBefore], [s.traces, s.tracesBefore]] as const).filter((p): p is readonly [number, number] => p[0] !== null && p[1] !== null);
      if (pairs.length && now(s)) s.change = changeOf(pairs.reduce((n, p) => n + p[0], 0), pairs.reduce((n, p) => n + p[1], 0));
    }
    const rank = (s: ServiceTrouble) => (s.monitors.some(m => m.alert) ? 0 : s.change === 'new' || s.change === 'up' ? 1 : s.monitors.length ? 2 : 3);
    const calm = [...chosen].filter(([key]) => !services.has(key));
    // Silence from a service that sends nothing isn't good news. Only say so when the list of services is complete.
    const heard = known && !known.problems.length ? new Set(known.services.map(s => s.name.toLowerCase())) : null;
    const unseen = heard && live ? calm.filter(([key]) => !heard.has(key)) : [];
    return {
      from, to, problems: [...problems], services: [...services.values()].sort((a, b) => rank(a) - rank(b) || now(b) - now(a) || a.name.localeCompare(b.name)),
      quiet: calm.filter(c => !unseen.includes(c)).map(c => c[1]).sort(), unseen: unseen.map(c => c[1]).sort(),
    };
  }

  /** What a service's errors say, and where they happened. */
  detail(name: string, env: string | null, time: HuntTime): Promise<TroubleDetail> {
    if (!isTag(name)) throw new DatadogError('That isn’t the name of a service.');
    return this.kept(JSON.stringify(['detail', name, env, time]), false, async () => {
      const { from, to } = this.times(time), tags = { env, services: [name] }, query = { logs: withSearchTags(FAILED.logs, tags), traces: withSearchTags(FAILED.traces, tags) };
      const ask = (kind: Kind) => ({ filter: { query: query[kind], from: iso(from), to: iso(to) }, sort: '-timestamp', page: { limit: READ[kind] } });
      type Entry = { attributes?: { message?: unknown; timestamp?: string; end_timestamp?: string; resource_name?: unknown; attributes?: Record<string, any>; custom?: Record<string, any> } };
      const settled = await Promise.allSettled([
        this.dd.call<{ data?: Entry[] }>('/api/v2/logs/events/search', 'logs_read_data', ask('logs')),
        this.dd.call<{ data?: Entry[] }>('/api/v2/spans/events/search', 'apm_read', { data: { type: 'search_request', attributes: ask('traces') } }),
        this.count('traces', query.traces, 'resource_name', from, to, 8, null),
      ] as const);
      const problems = new Set<string>();
      for (const r of settled) if (r.status === 'rejected') { if (!(r.reason instanceof DatadogError)) throw r.reason; problems.add(r.reason.message); }
      const logs = settled[0].status === 'fulfilled' ? settled[0].value.data ?? [] : [], spans = settled[1].status === 'fulfilled' ? settled[1].value.data ?? [] : [];
      const at = (v: string | undefined) => (v && Date.parse(v)) || from;
      const seen = [
        ...logs.map(({ attributes: a }) => ({ from: 'logs' as const, at: at(a?.timestamp), text: text(a?.message) || text(a?.attributes?.error?.message) || text(a?.attributes?.error?.kind) })),
        ...spans.map(({ attributes: a }) => ({ from: 'traces' as const, at: at(a?.end_timestamp), text: text(a?.custom?.error?.message) || text(a?.custom?.error?.type) })),
      ];
      const link = (path: string, q: string, times: Record<string, number>) => `${this.dd.web}${path}?${new URLSearchParams({ query: q, ...Object.fromEntries(Object.entries(times).map(([k, v]) => [k, String(Math.round(v))])) })}`;
      return {
        problems: [...problems], messages: groupMessages(seen).slice(0, 12), read: { logs: logs.length, traces: spans.length },
        operations: settled[2].status === 'fulfilled' ? settled[2].value.map(o => ({ name: redact(o.name).slice(0, 200), count: o.points.reduce((n, p) => n + p[1], 0) })) : [],
        logsUrl: link('/logs', query.logs, { from_ts: from, to_ts: to }), tracesUrl: link('/apm/traces', query.traces, { start: from, end: to }),
      };
    });
  }
}
