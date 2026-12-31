import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CELLS, Datadog, judgeKubernetes, metricFilter, readDashboard, toCells, type Points } from '../server/datadog.ts';

const MIN = 60_000, STEP = 300, NOW = Date.UTC(2026, 0, 2);
/** Builds the two age gauges from when runs started and succeeded, sampled every five minutes. */
export function ages(starts: number[], successes: number[], now = NOW, hours = 24) {
  const gauge = (events: number[]): Points => {
    const out: Points = [];
    for (let t = now - hours * 60 * MIN; t < now; t += STEP * 1000) {
      const inside = events.some(e => e > t && e < t + STEP * 1000);
      const before = events.filter(e => e <= t);
      if (inside) out.push([t, 0]); else if (before.length) out.push([t, (t - Math.max(...before)) / 1000]);
    }
    return out;
  };
  return { schedule: gauge(starts), success: gauge(successes) };
}
const hourly = Array.from({ length: 26 }, (_, i) => NOW - (i * 60 + 20) * MIN).reverse();
const after = (list: number[]) => list.map(s => s + 2 * MIN);
const judge = (starts: number[], successes: number[], extra: { failed?: number; suspended?: number } = {}) =>
  judgeKubernetes({ ...ages(starts, successes), failed: extra.failed ? [[NOW, extra.failed]] : [], suspended: extra.suspended ? [[NOW, 1]] : [] }, STEP, NOW);

test('a healthy hourly job is OK, and an old failed Job left in the cluster doesn’t change that', () => {
  const j = judge(hourly, after(hourly), { failed: 1 });
  assert.equal(j.status, 'ok');
  assert.ok(j.runs.every(r => r.outcome === 'ok'), JSON.stringify(j.runs));
  assert.ok(j.runs.length >= 23 && j.runs.length <= 26, String(j.runs.length));
});

test('finds the failed runs, including ones that later recovered', () => {
  const bad = new Set([5, 6]);
  const j = judge(hourly, after(hourly.filter((_, i) => !bad.has(i))));
  assert.equal(j.status, 'ok');
  assert.equal(j.runs.filter(r => r.outcome === 'failed').length, 2);
  const now = judge(hourly, after(hourly.slice(0, -3)), { failed: 1 });
  assert.equal(now.status, 'failed');
  assert.match(now.reason, /No success for 3 hours/);
});

test('spots jobs that stopped being scheduled, are running, suspended or silent', () => {
  const stopped = hourly.slice(0, -6);
  assert.equal(judge(stopped, after(stopped)).status, 'late');
  assert.match(judge(stopped, after(stopped)).reason, /Usually runs every 60 min/);
  const running = [...hourly, NOW - 6 * MIN];
  assert.equal(judge(running, after(hourly)).status, 'running');
  assert.equal(judge(hourly, after(hourly), { suspended: 1 }).status, 'suspended');
  assert.equal(judge([], []).status, 'unknown');
  const quiet = ages(hourly, after(hourly));
  assert.match(judgeKubernetes({ schedule: quiet.schedule.slice(0, -30), success: quiet.success.slice(0, -30), failed: [], suspended: [] }, STEP, NOW).reason, /No data for/);
});

test('a job that runs every two minutes reads as healthy, not failed', () => {
  const often = Array.from({ length: 725 }, (_, i) => NOW - i * 2 * MIN - 30_000).reverse();
  const j = judge(often, often.map(s => s + 20_000));
  assert.equal(j.status, 'ok');
  assert.ok(!j.runs.some(r => r.outcome === 'failed'));
  assert.ok(toCells(j.runs, NOW - 86_400_000, NOW).filter(c => c === 'ok' || c === 'unknown').length > CELLS * 0.9);
});

test('filters and dashboards are checked', () => {
  assert.equal(metricFilter(''), '*');
  assert.equal(metricFilter('{env:prod kube_namespace:billing}'), 'env:prod,kube_namespace:billing');
  assert.equal(metricFilter('env:prod AND kube_cronjob IN (a,b)'), 'env:prod AND kube_cronjob IN (a,b)');
  assert.throws(() => metricFilter('a} by {b'), /list of tags/);
  assert.throws(() => readDashboard({ name: 'x', sources: [] }), /at least one/);
  assert.throws(() => readDashboard({ name: 'x', sources: [{ type: 'logs', name: 'a' }] }), /finds successful runs/);
});

test('builds one view from Kubernetes, monitors and logs, and keeps going when one is refused', async () => {
  const good = ages(hourly.map(h => h - NOW + Date.now()), after(hourly).map(h => h - NOW + Date.now()), Date.now());
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  let calls = 0;
  const dd = new Datadog({ site: 'datadoghq.eu', apiKey: 'a', appKey: 'b', env: null, services: [] }, (async (input: string, init?: RequestInit) => {
    calls++;
    const url = new URL(input);
    if (url.pathname === '/api/v1/query') {
      const q = url.searchParams.get('query')!;
      const pointlist = q.includes('last_schedule') ? good.schedule : q.includes('last_successful') ? good.success : null;
      return reply({ status: 'ok', series: pointlist ? [{ tag_set: ['kube_cronjob:invoices', 'kube_namespace:billing'], pointlist }] : [] });
    }
    if (url.pathname === '/api/v1/monitor/search') return reply({ monitors: [{ id: 7, name: 'Backup', status: 'Alert', last_triggered_ts: Math.floor(Date.now() / 1000) - 3600 }] });
    const failing = String(init?.body).includes('error');
    if (String(init?.body).includes('denied')) return reply({ errors: ['Forbidden'] }, 403);
    return reply({ data: { buckets: [{ by: {}, computes: { c0: [{ time: new Date(Date.now() - 2 * 3_600_000).toISOString(), value: failing ? 0 : 3 }] } }] } });
  }) as typeof fetch);
  const view = await dd.view({ id: '1', name: 'All', sources: [
    { type: 'kubernetes', filter: '' }, { type: 'monitors', query: 'tag:cron' }, { type: 'logs', name: 'Azure timer', success: 'done', failure: 'error', everyMinutes: 30 }, { type: 'logs', name: 'x', success: 'denied', failure: '', everyMinutes: null },
  ] }, '24h');
  assert.deepEqual(view.jobs.map(j => [j.name, j.status]), [['Backup', 'failed'], ['Azure timer', 'late'], ['invoices', 'ok']]);
  assert.equal(view.jobs[0].url, 'https://app.datadoghq.eu/monitors/7');
  assert.deepEqual(view.problems, ['The Datadog application key needs the logs_read_data permission.']);
  const before = calls;
  await dd.view(view.dashboard, '24h');
  assert.equal(calls, before, 'a second look within a minute should use the cache');
});
