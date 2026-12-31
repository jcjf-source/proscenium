import { ImportError } from './archive.ts';
import { networkReason, type Fetcher } from './ado.ts';
import type { Config } from './env.ts';
import type { CronCell, CronDashboard, CronJob, CronRange, CronSource, CronStatus, CronView, DatadogTags, TagChoice } from '../shared/types.ts';

export class DatadogError extends ImportError {}

const RANGES: Record<CronRange, { ms: number; step: number }> = { '24h': { ms: 86_400_000, step: 300 }, '7d': { ms: 7 * 86_400_000, step: 900 } };
export const CELLS = 48;

/* Kubernetes ---------------------------------------------------------------- */

export type Points = [at: number, value: number][];
export interface Ages { schedule: Points; success: Points; suspended: Points; failed: Points }
interface Run { at: number; outcome: 'ok' | 'failed' | 'unknown' }

const span = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 90) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} hours` : `${Math.round(h / 24)} days`;
};

/**
 * Works out each run from two gauges: seconds since the last schedule, and since
 * the last success. Each drops when something happens. Counting failed Job
 * objects would be simpler but wrong, as Kubernetes keeps old ones around.
 */
export function readRuns(ages: Pick<Ages, 'schedule' | 'success'>, step: number): Run[] {
  const slack = step * 1000;
  const success = new Map(ages.success);
  const starts: { at: number; first: number }[] = [];
  for (const [i, [t, age]] of ages.schedule.entries()) {
    const before = ages.schedule[i - 1]?.[1];
    const after = ages.schedule[i + 1]?.[1] ?? Infinity;
    // The first point tells us about a run too, though it may have begun before the range.
    // Jobs that run more often than we get points never show a drop: their age just stays small.
    if (before === undefined || age < before - 1 || (before < step && age < step && after < step)) starts.push({ at: t - age * 1000, first: t });
  }
  return starts.map(({ at, first }, i): Run => {
    const next = starts[i + 1];
    let lastSeen: number | null = null;
    for (const [t] of ages.schedule) {
      const age = success.get(t);
      if (t < first || age === undefined) continue;
      const lastSuccess = t - age * 1000;
      if (!next || t < next.first) {
        if (lastSuccess >= at - 1000) return { at, outcome: 'ok' };
        lastSeen = lastSuccess;
        continue;
      }
      // First look after the next run began. A success in between belongs to this one.
      if (lastSuccess >= at && lastSuccess < next.at) return { at, outcome: 'ok' };
      // Otherwise it had its whole slot and never succeeded, or we didn't get a close enough look.
      return { at, outcome: lastSuccess < at - slack || (lastSeen !== null && lastSeen < at - slack) ? 'failed' : 'unknown' };
    }
    return { at, outcome: 'unknown' };
  });
}

export function judgeKubernetes(ages: Ages, step: number, now: number): { status: CronStatus; reason: string; lastRun: number | null; lastSuccess: number | null; runs: Run[] } {
  const last = <T,>(p: T[]) => p[p.length - 1];
  const s = last(ages.schedule), ok = last(ages.success);
  const newest = Math.max(s?.[0] ?? 0, ok?.[0] ?? 0);
  const lastRun = s ? s[0] - s[1] * 1000 : null;
  const lastSuccess = ok ? ok[0] - ok[1] * 1000 : null;
  const runs = readRuns(ages, step);
  const answer = (status: CronStatus, reason: string) => ({ status, reason, lastRun, lastSuccess, runs });

  if ((last(ages.suspended)?.[1] ?? 0) >= 1) return answer('suspended', 'Suspended in Kubernetes');
  if (!newest || now - newest > Math.max(20 * 60_000, step * 3000)) return answer('unknown', newest ? `No data for ${span(now - newest)}` : 'No data');
  if (lastRun === null) return answer('unknown', 'Hasn’t run yet');

  const gaps = runs.slice(1).map((r, i) => r.at - runs[i].at);
  const usual = gaps.length >= 3 ? Math.max(...gaps) : null;
  const since = now - lastRun;
  if (lastSuccess !== null && (lastSuccess >= lastRun - 1000 || ok[1] < step)) {
    if (usual && since > usual * 1.5 + step * 2000) return answer('late', `Usually runs every ${span([...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)])}, but hasn’t for ${span(since)}`);
    return answer('ok', 'Last run succeeded');
  }
  if (since < Math.max(15 * 60_000, step * 2000) && last(runs.slice(0, -1))?.outcome !== 'failed') return answer('running', `Started ${span(since)} ago`);
  if ((last(ages.failed)?.[1] ?? 0) > 0) return answer('failed', lastSuccess ? `No success for ${span(now - lastSuccess)}` : 'No success recorded');
  // Nothing says it failed, so don't claim it did: long jobs look like this too.
  return answer('late', `Started ${span(since)} ago and hasn’t finished successfully`);
}

export function toCells(runs: { at: number; outcome: 'ok' | 'failed' | 'unknown' }[], from: number, to: number): CronCell[] {
  const cells: CronCell[] = new Array(CELLS).fill('none');
  for (const r of runs) {
    if (r.at < from || r.at > to) continue;
    const i = Math.min(CELLS - 1, Math.floor(((r.at - from) / (to - from)) * CELLS));
    const was = cells[i];
    cells[i] = was === 'none' || was === 'unknown' ? r.outcome : r.outcome === 'unknown' || was === r.outcome ? was : 'mixed';
  }
  return cells;
}

/** Accepts tags separated by commas or spaces, or a full boolean filter. */
export function metricFilter(text: string): string {
  const value = text.trim().replace(/^\{|\}$/g, '').trim();
  if (/[{}]/.test(value)) throw new DatadogError('A Kubernetes filter is a list of tags, such as kube_namespace:billing.');
  if (!value) return '*';
  return /\b(AND|OR|NOT|IN)\b/.test(value) ? value : value.split(/[\s,]+/).filter(Boolean).join(',');
}

/** Adds the chosen environment and services to a metric filter. Datadog doesn't allow commas and words like AND in the same one. */
export function withMetricTags(filter: string, { env, services }: TagChoice): string {
  // Tags on metrics are always lower case, with anything unusual turned into an underscore.
  const tag = (v: string) => v.toLowerCase().replace(/[^\p{L}\p{N}_\-:./]/gu, '_');
  const own = [env && `env:${tag(env)}`, services.length === 1 && `service:${tag(services[0])}`, services.length > 1 && `service IN (${services.map(tag).join(',')})`].filter(Boolean) as string[];
  if (!own.length) return filter;
  if (filter === '*') return own.join(services.length > 1 ? ' AND ' : ',');
  const words = /\b(AND|OR|NOT|IN)\b/.test(filter);
  if (!words && services.length < 2) return [filter, ...own].join(',');
  return [`(${words ? filter : filter.split(',').map(t => t.replace(/^!/, 'NOT ')).join(' AND ')})`, ...own].join(' AND ');
}
/** The same for searches, which logs and monitors use. */
export function withSearchTags(query: string, { env, services }: TagChoice): string {
  const own = [env && `env:"${env}"`, services.length === 1 && `service:"${services[0]}"`, services.length > 1 && `service:(${services.map(s => `"${s}"`).join(' OR ')})`].filter(Boolean);
  return own.length && query.trim() ? `(${query.trim()}) ${own.join(' ')}` : query;
}
const tagWords = ({ env, services }: TagChoice) => [env && `env:${env}`, services.length && `service:${services.join(' or ')}`].filter(Boolean).join(' and ');

/* The client ---------------------------------------------------------------- */

interface Series { tag_set?: string[]; scope?: string; pointlist?: [number, number | null][] }
type Counts = { time: number; value: number }[];

export class Datadog {
  private readonly dd: Config['datadog'];
  private readonly get: Fetcher;
  private cache = new Map<string, { until: number; view: Promise<CronView> }>();

  constructor(dd: Config['datadog'], get: Fetcher = fetch) { this.dd = dd; this.get = get; }

  get ready() { return !!(this.dd.site && this.dd.apiKey && this.dd.appKey); }
  /** The web app is at app.<site> for two-part sites, and at the site itself for regions like us5.datadoghq.com. */
  private get web() { return `https://${this.dd.site!.split('.').length === 2 ? 'app.' : ''}${this.dd.site}`; }

  private async call<T>(path: string, needs: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.get(`https://api.${this.dd.site}${path}`, {
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000),
        headers: { 'DD-API-KEY': this.dd.apiKey!, 'DD-APPLICATION-KEY': this.dd.appKey!, 'content-type': 'application/json' },
      });
    } catch (e) { throw new DatadogError(`Couldn’t reach Datadog: ${networkReason(e)}.`); }
    if (res.status === 401 || res.status === 403) throw new DatadogError(`The Datadog application key needs the ${needs} permission.`);
    if (res.status === 429) throw new DatadogError('Datadog’s rate limit was reached. This will work again shortly.');
    const json = await res.json().catch(() => null) as (T & { errors?: string[]; error?: string; status?: string }) | null;
    if (!res.ok || !json || json.error) throw new DatadogError(`Datadog couldn’t run this query: ${json?.errors?.[0] ?? json?.error ?? `HTTP ${res.status}`}`);
    return json;
  }

  private async metric(name: string, filter: string, from: number, to: number, step: number): Promise<Map<string, Points>> {
    const query = `max:${name}{${filter}} by {kube_cronjob,kube_namespace}.rollup(min, ${step})`;
    const { series = [] } = await this.call<{ series?: Series[] }>(`/api/v1/query?${new URLSearchParams({ from: String(Math.floor(from / 1000)), to: String(Math.floor(to / 1000)), query })}`, 'timeseries_query');
    const out = new Map<string, Points>();
    for (const s of series) {
      const tags = Object.fromEntries((s.tag_set?.length ? s.tag_set : s.scope?.split(',') ?? []).map(t => { const i = t.indexOf(':'); return [t.slice(0, i), t.slice(i + 1)]; }));
      if (!tags.kube_cronjob || tags.kube_cronjob === 'N/A') continue;
      out.set(`${tags.kube_namespace ?? ''}/${tags.kube_cronjob}`, (s.pointlist ?? []).filter((p): p is [number, number] => p[1] !== null));
    }
    return out;
  }

  private async kubernetes(source: Extract<CronSource, { type: 'kubernetes' }>, tags: TagChoice, from: number, to: number, step: number): Promise<CronJob[]> {
    const filter = withMetricTags(metricFilter(source.filter), tags);
    const names = ['cronjob.duration_since_last_schedule', 'cronjob.duration_since_last_successful', 'cronjob.spec_suspend', 'job.completion.failed'];
    const [schedule, success, suspended, failed] = await Promise.all(names.map(n => this.metric(`kubernetes_state.${n}`, filter, from, to, step)));
    const keys = new Set([...schedule.keys(), ...success.keys(), ...suspended.keys()]);
    if (!keys.size && tagWords(tags)) throw new DatadogError(`No Kubernetes cron jobs are tagged ${tagWords(tags)}. Jobs get these tags from the tags.datadoghq.com labels on them, or from the Datadog agent.`);
    if (!keys.size) throw new DatadogError(`No Kubernetes cron jobs found for ${filter === '*' ? 'any tag' : filter}. Check the filter, and that the Datadog agent has kubernetes_state_core turned on.`);
    return [...keys].map(key => {
      const j = judgeKubernetes({ schedule: schedule.get(key) ?? [], success: success.get(key) ?? [], suspended: suspended.get(key) ?? [], failed: failed.get(key) ?? [] }, step, to);
      const [namespace, name] = [key.slice(0, key.indexOf('/')), key.slice(key.indexOf('/') + 1)];
      return { key: `k8s:${key}`, name, group: namespace, status: j.status, reason: j.reason, lastRun: j.lastRun, lastSuccess: j.lastSuccess, history: toCells(j.runs, from, to), url: null };
    });
  }

  private async monitors(source: Extract<CronSource, { type: 'monitors' }>, tags: TagChoice): Promise<CronJob[]> {
    const { monitors = [] } = await this.call<{ monitors?: { id: number; name: string; status: string; last_triggered_ts?: number | null }[] }>(`/api/v1/monitor/search?${new URLSearchParams({ query: withSearchTags(source.query, tags), per_page: '100' })}`, 'monitors_read');
    if (!monitors.length) throw new DatadogError(`No monitors match "${source.query}"${tagWords(tags) && ` with ${tagWords(tags)}`}.`);
    const map: Record<string, [CronStatus, string]> = { OK: ['ok', 'Monitor is OK'], Alert: ['failed', 'Monitor is alerting'], Warn: ['late', 'Monitor is warning'], 'No Data': ['unknown', 'Monitor has no data'] };
    return monitors.map(m => {
      const [status, reason] = map[m.status] ?? ['unknown', `Monitor is ${m.status.toLowerCase()}`];
      const ts = m.last_triggered_ts ?? 0;
      const at = ts ? (ts < 1e12 ? ts * 1000 : ts) : null;
      return { key: `monitor:${m.id}`, name: m.name, group: 'Monitor', status, reason: at ? `${reason}. Last alerted ${span(Date.now() - at)} ago` : reason, lastRun: null, lastSuccess: null, history: null, url: `${this.web}/monitors/${m.id}` };
    });
  }

  private async count(query: string, from: number, to: number, seconds: number): Promise<Counts> {
    const { data } = await this.call<{ data?: { buckets?: { computes?: Record<string, { time: string; value: number }[]> }[] } }>('/api/v2/logs/analytics/aggregate', 'logs_read_data', {
      compute: [{ aggregation: 'count', type: 'timeseries', interval: `${seconds}s` }], filter: { query, from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    });
    const points = Object.values(data?.buckets?.[0]?.computes ?? {})[0];
    return Array.isArray(points) ? points.map(p => ({ time: Date.parse(p.time), value: p.value })).filter(p => p.value > 0) : [];
  }

  private async logs({ success, failure, ...source }: Extract<CronSource, { type: 'logs' }>, tags: TagChoice, from: number, to: number): Promise<CronJob[]> {
    const works = withSearchTags(success, tags), fails = withSearchTags(failure, tags);
    const seconds = Math.round((to - from) / 1000 / CELLS / 60) * 60;
    const [good, bad] = await Promise.all([this.count(works, from, to, seconds), fails.trim() ? this.count(fails, from, to, seconds) : Promise.resolve([] as Counts)]);
    const newest = (c: Counts) => (c.length ? Math.max(...c.map(p => p.time)) : null);
    const lastGood = newest(good), lastBad = newest(bad);
    const every = source.everyMinutes ? source.everyMinutes * 60_000 : null;
    let status: CronStatus = 'ok', reason = 'Last run succeeded';
    if (lastGood === null && lastBad === null) [status, reason] = every ? ['late', 'No runs logged in this period'] : ['unknown', 'No runs logged in this period'];
    // Counts arrive in buckets, so a tie means both happened. Show the problem.
    else if (lastBad !== null && lastBad >= (lastGood ?? 0)) [status, reason] = ['failed', lastGood ? `No success for ${span(to - lastGood)}` : 'No success in this period'];
    else if (every && to - lastGood! - seconds * 1000 > every) [status, reason] = ['late', `Should run every ${span(every)}, but hasn’t for ${span(to - lastGood!)}`];
    const runs = [...good.map(p => ({ at: p.time, outcome: 'ok' as const })), ...bad.map(p => ({ at: p.time, outcome: 'failed' as const }))].map(r => ({ ...r, at: Math.max(from, r.at) }));
    return [{ key: `logs:${source.name}:${success}`, name: source.name, group: 'Logs', status, reason, lastRun: Math.max(lastGood ?? 0, lastBad ?? 0) || null, lastSuccess: lastGood, history: toCells(runs, from, to), url: `${this.web}/logs?${new URLSearchParams({ query: fails.trim() || works })}` }];
  }

  private known: { until: number; tags: Promise<DatadogTags> } | null = null;
  /** The environments and services Datadog has seen in the last day. Kept for ten minutes. */
  tags(): Promise<DatadogTags> {
    if (!this.known || this.known.until < Date.now()) {
      const tags = this.findTags();
      const mine = this.known = { until: Date.now() + 600_000, tags };
      // Problems are worth another look sooner.
      tags.then(t => { if (t.problems.length) mine.until = Math.min(mine.until, Date.now() + 30_000); }, () => { mine.until = 0; });
    }
    return this.known.tags;
  }

  private async findTags(): Promise<DatadogTags> {
    const to = Date.now(), from = to - 86_400_000;
    type Pair = [env: string | undefined, service: string | undefined];
    // Together these can't make more than 10,000 groups, which is Datadog's limit.
    const group_by = [{ facet: 'service', limit: 500, missing: 'N/A' }, { facet: 'env', limit: 20, missing: 'N/A' }];
    const filter = { query: '*', from: new Date(from).toISOString(), to: new Date(to).toISOString() }, compute = [{ aggregation: 'count', type: 'total' }];
    type By = Record<string, unknown> | undefined;
    const pair = (by: By): Pair => [by?.env, by?.service].map(v => (typeof v === 'string' ? v : undefined)) as Pair;
    const results = await Promise.allSettled([
      this.call<{ data?: { buckets?: { by?: By }[] } }>('/api/v2/logs/analytics/aggregate', 'logs_read_data', { compute, filter, group_by }).then(r => (r.data?.buckets ?? []).map(b => pair(b.by))),
      this.call<{ data?: { attributes?: { by?: By } }[] }>('/api/v2/spans/analytics/aggregate', 'apm_read', { data: { type: 'aggregate_request', attributes: { compute, filter, group_by } } }).then(r => (r.data ?? []).map(b => pair(b.attributes?.by))),
      this.call<{ data?: { attributes?: { services?: string[] } } }>('/api/v2/apm/services?filter%5Benv%5D=*', 'apm_read').then(r => (r.data?.attributes?.services ?? []).map((s): Pair => [undefined, s])),
      this.call<{ series?: Series[] }>(`/api/v1/query?${new URLSearchParams({ from: String(Math.floor(to / 1000) - 3600), to: String(Math.floor(to / 1000)), query: 'max:kubernetes_state.cronjob.duration_since_last_schedule{*} by {env,service}' })}`, 'timeseries_query').then(r => (r.series ?? []).map((s): Pair => {
        const tags = Object.fromEntries((s.tag_set?.length ? s.tag_set : s.scope?.split(',') ?? []).map(t => { const i = t.indexOf(':'); return [t.slice(0, i), t.slice(i + 1)]; }));
        return [tags.env, tags.service];
      })),
    ]);
    const envs = new Map<string, string>(), services = new Map<string, { name: string; envs: Set<string> }>();
    const real = (v: string | undefined) => (v && v !== 'N/A' && isTag(v) ? v : null);
    const problems = new Set<string>();
    for (const r of results) {
      if (r.status === 'rejected') { if (!(r.reason instanceof DatadogError)) throw r.reason; problems.add(r.reason.message); continue; }
      for (const [e, s] of r.value) {
        const env = real(e), service = real(s);
        // Logs and metrics can spell the same thing with different capitals. The first spelling is used.
        if (env && !envs.has(env.toLowerCase())) envs.set(env.toLowerCase(), env);
        if (!service) continue;
        const known = services.get(service.toLowerCase()) ?? { name: service, envs: new Set<string>() };
        if (env) known.envs.add(envs.get(env.toLowerCase())!);
        services.set(service.toLowerCase(), known);
      }
    }
    const sorted = (list: string[]) => list.sort((a, b) => a.localeCompare(b));
    return { envs: sorted([...envs.values()]), services: [...services.values()].map(s => ({ name: s.name, envs: sorted([...s.envs]) })).sort((a, b) => a.name.localeCompare(b.name)), problems: [...problems] };
  }

  /** Kept for a minute, so several open tabs don't use up the rate limit. */
  view(dashboard: CronDashboard, range: CronRange, fresh = false): Promise<CronView> {
    const key = JSON.stringify([dashboard, range]);
    const hit = this.cache.get(key);
    if (hit && !fresh && hit.until > Date.now()) return hit.view;
    if (this.cache.size > 50) this.cache.clear();
    const view = this.load(dashboard, range);
    this.cache.set(key, { until: Date.now() + 55_000, view });
    return view;
  }

  private async load(dashboard: CronDashboard, range: CronRange): Promise<CronView> {
    const { ms, step } = RANGES[range];
    const to = Date.now(), from = to - ms;
    const results = await Promise.allSettled(dashboard.sources.map(s => (s.type === 'kubernetes' ? this.kubernetes(s, dashboard, from, to, step) : s.type === 'monitors' ? this.monitors(s, dashboard) : this.logs(s, dashboard, from, to))));
    const order: CronStatus[] = ['failed', 'late', 'unknown', 'running', 'ok', 'suspended'];
    const jobs = new Map<string, CronJob>();
    const problems = new Set<string>();
    for (const r of results) {
      if (r.status === 'fulfilled') for (const j of r.value) jobs.set(j.key, j);
      else if (r.reason instanceof DatadogError) problems.add(r.reason.message);
      else throw r.reason;
    }
    return { dashboard, range, from, to, problems: [...problems], jobs: [...jobs.values()].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.group.localeCompare(b.group) || a.name.localeCompare(b.name)) };
  }
}

/** Anything that could end a quoted value, or a filter, isn't a tag. */
const isTag = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= 200 && !/["\\{}()*,\p{Cc}]/u.test(v);
export function readTags(input: unknown): TagChoice {
  const { env, services } = (input ?? {}) as Record<string, unknown>;
  return { env: isTag(env) ? env.trim() : null, services: Array.isArray(services) ? [...new Set(services.filter(isTag).map(s => s.trim()))].slice(0, 50) : [] };
}

/** Checks a dashboard sent by the page before it's saved. */
export function readDashboard(input: unknown): Omit<CronDashboard, 'id'> {
  const value = input as { name?: unknown; sources?: unknown } | null;
  const text = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 2000) : '');
  const name = text(value?.name).slice(0, 100);
  if (!name) throw new DatadogError('Give the dashboard a name.');
  const sources = (Array.isArray(value?.sources) ? value.sources : []).slice(0, 30).map((s: Record<string, unknown>): CronSource => {
    if (s?.type === 'kubernetes') { metricFilter(text(s.filter)); return { type: 'kubernetes', filter: text(s.filter) }; }
    if (s?.type === 'monitors') { if (!text(s.query)) throw new DatadogError('Enter a search for the monitors.'); return { type: 'monitors', query: text(s.query) }; }
    if (s?.type === 'logs') {
      if (!text(s.name) || !text(s.success)) throw new DatadogError('A log job needs a name and a search that finds successful runs.');
      const every = Number(s.everyMinutes);
      return { type: 'logs', name: text(s.name), success: text(s.success), failure: text(s.failure), everyMinutes: Number.isFinite(every) && every > 0 ? every : null };
    }
    throw new DatadogError('That kind of source isn’t supported.');
  });
  if (!sources.length) throw new DatadogError('Add at least one source of jobs.');
  return { name, sources, ...readTags(input) };
}
