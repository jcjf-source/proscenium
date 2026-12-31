import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Datadog } from '../server/datadog.ts';
import { changeOf, firstLine, groupMessages, Hunter, monitorTags } from '../server/hunt.ts';
import type { Fetcher } from '../server/ado.ts';

const HOUR = 3_600_000;
interface Asked { path: string; body: any }
/** A pretend Datadog. `errors` gives each service's log and trace errors now and before. */
function pretend(errors: Record<string, { logs?: [number, number]; traces?: [number, number] }>, extra: { monitors?: object[]; total?: number; seen?: string[]; refuse?: RegExp; logs?: object[]; spans?: object[]; operations?: [string, number][] } = {}) {
  const asked: Asked[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const get = (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input)), body = init?.body ? JSON.parse(String(init.body)) : null;
    asked.push({ path: url.pathname + decodeURIComponent(url.search), body });
    if (extra.refuse?.test(url.pathname)) return json({ errors: ['Forbidden'] }, 403);
    if (url.pathname.endsWith('/monitor/search')) return json({ monitors: extra.monitors ?? [], metadata: { total_count: extra.total ?? extra.monitors?.length ?? 0 } });
    if (url.pathname.endsWith('/logs/events/search')) return json({ data: extra.logs ?? [] });
    if (url.pathname.endsWith('/spans/events/search')) return json({ data: extra.spans ?? [] });
    if (!url.pathname.endsWith('/analytics/aggregate')) return json({ data: { attributes: { services: [] } }, series: [] });
    const spans = url.pathname.includes('/spans/'), ask = spans ? body.data.attributes : body;
    const wrap = (list: { by: object; value: unknown }[]) => json(spans ? { data: list.map(x => ({ attributes: { by: x.by, compute: { c0: x.value } } })) } : { data: { buckets: list.map(x => ({ by: x.by, computes: { c0: x.value } })) } });
    if (ask.group_by.length > 1) return wrap((extra.seen ?? []).map(service => ({ by: { service, env: 'test' }, value: 1 })));
    if (ask.group_by[0].facet === 'resource_name') return wrap((extra.operations ?? []).map(([n, value]) => ({ by: { resource_name: n }, value })));
    const early = Date.parse(ask.filter.to) < Date.now() - HOUR / 2 && ask.compute[0].type === 'total', kind = spans ? 'traces' : 'logs';
    return wrap(Object.entries(errors).flatMap(([service, e]) => { const n = e[kind]?.[early ? 1 : 0]; return n ? [{ by: { service }, value: early ? n : [{ time: ask.filter.from, value: n - 1 }, { time: ask.filter.to, value: 1 }] }] : []; }));
  }) as unknown as Fetcher;
  return { asked, hunter: new Hunter(new Datadog({ site: 'datadoghq.eu', apiKey: 'a', appKey: 'b', env: null, services: [] }, get)) };
}
const all = { env: null, services: [] };

test('finds which services are getting worse, and puts them first', async () => {
  const { hunter, asked } = pretend({ steady: { logs: [900, 880] }, fresh: { traces: [3, 0] }, rising: { logs: [60, 20], traces: [5, 5] }, better: { logs: [10, 90] }, alerting: {} }, {
    monitors: [{ id: 7, name: 'Payments are slow', status: 'Alert', tags: ['service:Alerting'] }, { id: 8, name: 'Elsewhere', status: 'Alert', tags: ['service:other', 'env:prod'] }, { id: 9, name: 'Fine', status: 'OK', tags: ['service:steady'] }],
  });
  const hunt = await hunter.look({ env: 'test', services: [] }, { range: '24h' });
  assert.deepEqual(hunt.services.map(s => [s.name, s.change]), [['Alerting', null], ['rising', 'up'], ['fresh', 'new'], ['steady', 'same'], ['better', 'down']].map(([n, c]) => [n === 'Alerting' ? 'alerting' : n, c]));
  const rising = hunt.services[1];
  assert.deepEqual([rising.logs, rising.logsBefore, rising.traces, rising.tracesBefore], [60, 20, 5, 5], 'logs and traces answer in different shapes');
  assert.deepEqual([rising.cells.length, rising.cells[0], rising.cells[23]], [24, 63, 2]);
  assert.deepEqual([hunt.problems, hunt.quiet, hunt.unseen], [[], [], []]);
  assert.equal(hunt.services[0].monitors[0].url, 'https://app.datadoghq.eu/monitors/7');
  const groups = asked.filter(a => a.path.endsWith('aggregate'));
  assert.equal(groups.length, 4);
  for (const g of groups) assert.deepEqual((g.body.data?.attributes ?? g.body).group_by[0].sort, { type: 'measure', aggregation: 'count', order: 'desc' }, 'otherwise the limit keeps the first names, not the worst services');
  await hunter.look({ env: 'test', services: [] }, { range: '24h' });
  assert.equal(asked.length, 5, 'asked once, then kept');
});

test('says when a chosen service is quiet, and when it simply hasn’t been heard from', async () => {
  const { hunter, asked } = pretend({ payments: { logs: [4, 4] } }, { seen: ['payments', 'Fees'], monitors: [{ id: 1, name: 'x', status: 'Warn', scopes: ['env:test,service:fees'] }, { id: 2, name: 'y', status: 'Alert', tags: ['service:not-chosen'] }] });
  const hunt = await hunter.look({ env: 'test', services: ['payments', 'fees', 'gone', 'Payments-API'] }, { range: '1h' });
  assert.deepEqual([hunt.services.map(s => s.name), hunt.quiet, hunt.unseen], [['fees', 'payments'], [], ['Payments-API', 'gone']]);
  assert.match(asked.find(a => a.path.includes('logs/analytics'))!.body.filter.query, /^\(status:\(error OR critical OR alert OR emergency\)\) env:"test" service:\("payments" OR "fees"/);
});

test('never calls something fine that it couldn’t check', async () => {
  const some = pretend({ a: { traces: [5, 1] } }, { refuse: /logs|monitor/ });
  const hunt = await some.hunter.look({ env: null, services: ['a', 'b'] }, { range: '24h' });
  assert.deepEqual([hunt.services[0].logs, hunt.services[0].traces, hunt.services[0].change], [null, 5, 'same']);
  assert.deepEqual([hunt.quiet, hunt.unseen], [['b'], []], 'the list of services isn’t complete, so it isn’t called unheard of');
  assert.match(hunt.problems.join(' '), /logs_read_data.*monitors_read/);
  const none = pretend({}, { refuse: /./ });
  await assert.rejects(none.hunter.look(all, { range: '24h' }), /permission/);
  await assert.rejects(none.hunter.look(all, { range: '24h' }), /permission/);
  assert.ok(none.asked.length > 5, 'a failure isn’t kept');
});

test('looks at the time of a run, without today’s monitors', async () => {
  const { hunter, asked } = pretend({ a: { logs: [2, 0] } }, { monitors: [{ id: 1, name: 'now', status: 'Alert', tags: ['service:a'] }] });
  const from = Date.now() - 100 * HOUR, hunt = await hunter.look(all, { from, to: from + HOUR });
  assert.ok(!asked.some(a => a.path.includes('monitor')));
  assert.deepEqual([hunt.from, hunt.to], [from, from + HOUR]);
  assert.deepEqual(asked.map(a => (a.body.data?.attributes ?? a.body).filter.from).sort(), [from - HOUR, from - HOUR, from, from].map(t => new Date(t).toISOString()));
});

test('reads what a service’s errors say, with logins hidden', async () => {
  const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const { hunter, asked } = pretend({}, {
    logs: [{ attributes: { timestamp: at(1), message: '{"level":"error","message":"Order 812 failed: password=hunter2"}' } }, { attributes: { timestamp: at(5), message: 'Order 44 failed: password=other\n  at x.js:1:2' } }, { attributes: { timestamp: at(2), message: '', attributes: { error: { message: 'Pool is empty' } } } }],
    spans: [{ attributes: { end_timestamp: at(3), custom: { error: { message: 'connect ECONNREFUSED 10.0.0.4:5432' } } } }, { attributes: { end_timestamp: at(3) } }], operations: [['POST /v1/payments', 40]],
  });
  const d = await hunter.detail('pay ments', 'test', { range: '24h' });
  assert.deepEqual(d.messages.map(m => [m.text, m.count, m.from]), [['Order 812 failed: password=[redacted]', 2, 'logs'], ['Pool is empty', 1, 'logs'], ['connect ECONNREFUSED 10.0.0.4:5432', 1, 'traces']]);
  assert.deepEqual([d.read, d.operations], [{ logs: 3, traces: 2 }, [{ name: 'POST /v1/payments', count: 40 }]]);
  assert.match(asked[0].body.filter.query, /env:"test" service:"pay ments"$/);
  assert.match(d.logsUrl, /^https:\/\/app\.datadoghq\.eu\/logs\?query=.*from_ts=\d+&to_ts=\d+$/);
  assert.throws(() => hunter.detail('a" OR service:"b', null, { range: '24h' }), /name of a service/);
});

test('small helpers', () => {
  assert.deepEqual([changeOf(5, 0), changeOf(0, 0), changeOf(7, 4), changeOf(60, 40), changeOf(20, 40), changeOf(1, null)], ['new', 'same', 'same', 'up', 'down', null]);
  assert.equal(firstLine('\n\n \u001b[31mBoom\u001b[0m\nmore'), 'Boom');
  assert.equal(firstLine('{not json'), '{not json');
  assert.equal(groupMessages([{ text: 'a 1', at: 1, from: 'logs' }, { text: 'a 1', at: 1, from: 'traces' }]).length, 2);
  assert.deepEqual(monitorTags({ id: 1, name: '', status: 'Alert', tags: ['Service:A'], scopes: ['env:test,host:x'], query: 'avg:x{service:b-c,env:$env} > 1' }), { services: ['a', 'b-c'], envs: ['test'] });
});
