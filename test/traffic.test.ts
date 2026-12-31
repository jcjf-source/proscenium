import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ImportError } from '../server/archive.ts';
import { readTraffic, suspects, type ApiCall } from '../server/traffic.ts';
import { makeZip, samples, setup } from './helpers.ts';

const WALL = 1_800_000_000_000;
const MONO = 5000.25;
const context = (extra: object = {}) => ({ version: 10, type: 'context-options', origin: 'library', wallTime: WALL, monotonicTime: MONO, ...extra });

interface Net { method?: string; url?: string; type?: string | null; status?: number; at?: number; time?: number; mime?: string; body?: string; post?: object; sent?: object; got?: object; content?: object; extra?: object; failure?: string }
const headers = (h: object = {}) => Object.entries(h).map(([name, value]) => ({ name, value }));
const net = (n: Net) => ({
  type: 'resource-snapshot',
  snapshot: {
    startedDateTime: '2020-01-01T00:00:00.000Z', time: n.time ?? 10, _monotonicTime: MONO + (n.at ?? 100), ...(n.type === null ? {} : { _resourceType: n.type ?? 'fetch' }),
    request: { method: n.method ?? 'GET', url: n.url ?? 'https://shop.test/api/a', headers: headers(n.sent), postData: n.post },
    response: { status: n.status ?? 200, headers: headers(n.got), content: { mimeType: n.mime ?? 'application/json', ...(n.body ? { _file: n.body } : {}), ...n.content }, _failureText: n.failure },
    ...n.extra,
  },
});
const viaTest = { _apiRequestRef: 'request-context@1' };
const jsonl = (...events: unknown[]) => events.map(e => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';

async function read(t: TestContext, network: unknown[], more: Record<string, string | Buffer> = {}) {
  const { dir } = await setup(t);
  return readTraffic(await makeZip(join(dir, 'trace.zip'), { '0-trace.trace': jsonl(context()), '0-trace.network': jsonl(...network), ...more }));
}

const call = (c: Partial<ApiCall>): ApiCall => ({ method: 'GET', url: 'https://shop.test/api/a', status: 200, failure: null, startedAt: 1000, durationMs: 10, kind: 'page', mocked: false, contentType: null, requestBody: null, responseBody: null, traceIds: [], ...c });

test('keeps API calls and drops everything else', async t => {
  const { calls, truncated } = await read(t, [
    net({ url: 'https://shop.test/', type: 'document' }),
    net({ url: 'https://shop.test/broken', type: 'document', status: 500, mime: 'text/html' }),
    net({ url: 'https://shop.test/left', type: 'document', status: -1, failure: 'net::ERR_ABORTED' }),
    ...['script', 'stylesheet', 'image', 'font', 'ping', 'websocket'].map(type => net({ url: `https://shop.test/${type}`, type, status: 500 })),
    net({ url: 'https://www.google-analytics.com/g/collect?v=2' }),
    net({ url: 'https://o1.ingest.sentry.io/api/12/envelope/' }),
    net({ url: 'https://shop.test/collect', type: 'xhr' }),
    net({ url: 'https://shop.test/api/orders', method: 'POST', type: null, extra: viaTest }),
    net({ url: 'https://shop.test/api/old', type: null, extra: { _apiRequest: true } }),
    net({ url: 'data:application/json,{}' }),
  ]);
  assert.deepEqual(calls.map(c => `${c.kind} ${c.method} ${new URL(c.url).pathname}`).sort(), ['page GET /broken', 'page GET /collect', 'test GET /api/old', 'test POST /api/orders']);
  assert.equal(truncated, false);
});

test('redacts URLs and bodies, and only keeps correlation headers', async t => {
  const big = JSON.stringify({ message: 'x'.repeat(200_000), password: 'hunter2' });
  const { calls } = await read(t, [
    net({
      at: 1, method: 'POST', url: 'https://james:s3cret-url@shop.test/api/a?token=s3cret-url&page=2&api_key=s3cret-url&code=s3cret-url&X-Amz-Signature=s3cret-url&%74oken=s3cret-url&country_code=GB',
      post: { mimeType: 'application/json', _file: 'resources/req.json' }, body: 'resources/res.json',
      sent: { Authorization: 'Bearer s3cret-header', Cookie: 'sid=s3cret-header', 'X-Datadog-Trace-Id': '123456', traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
      got: { 'set-cookie': 'sid=s3cret-header', 'x-request-id': 'req-9', 'x-correlation-id': '<script>' },
    }),
    net({ at: 2, post: { mimeType: 'application/x-www-form-urlencoded', _sha1: 'form.dat' }, mime: 'image/png', body: 'resources/pic.png' }),
    net({ at: 3, body: 'resources/big.json' }),
    net({ at: 4, body: 'resources/missing.json' }),
    net({ at: 5, mime: 'text/xml', content: { text: '<a><Password type="x">s3cret</Password><b>ok</b></a>' } }),
    net({ at: 6, status: -1, failure: 'failed for https://shop.test/?token=s3cret' }),
  ], {
    'resources/req.json': '{"user":"james","password":"s3cret\\"s3cret","card_number":4111,"tokens":[["s3cret"],"s3cret"],"nested":"{\\"token\\":\\"s3cret\\",\\"ok\\":1}"}',
    'resources/res.json': '{"code":"OUT_OF_STOCK","items":[{"token":"s3cret","id":7}],"next":"https://shop.test/x?signature=s3cret&a=1","accessToken":"s3cret unclosed',
    'resources/form.dat': 'password=s3cret&code=s3cret&qty=2', 'resources/pic.png': 'not text', 'resources/big.json': big,
  });
  const [first, form, large, missing, xml, failure] = calls;
  assert.doesNotMatch(JSON.stringify(calls), /s3cret|hunter2/);
  assert.match(first.url, /page=2/);
  assert.match(first.url, /country_code=GB/);
  assert.equal(new URL(first.url).pathname, '/api/a');
  assert.match(first.requestBody!, /"user":"james"/);
  assert.match(first.requestBody!, /\\"ok\\":1/);
  assert.match(first.responseBody!, /"code":"OUT_OF_STOCK"/);
  assert.match(first.responseBody!, /"id":7/);
  assert.deepEqual(first.traceIds, [
    { header: 'x-datadog-trace-id', value: '123456' },
    { header: 'traceparent', value: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
    { header: 'x-request-id', value: 'req-9' },
  ]);
  assert.equal(form.requestBody, 'password=[redacted]&code=[redacted]&qty=2');
  assert.equal(form.responseBody, null);
  assert.equal(large.responseBody!.length, 4097);
  assert.equal(missing.responseBody, null);
  assert.equal(xml.responseBody, '<a><Password type="x">[redacted]</Password><b>ok</b></a>');
  assert.equal(failure.failure, 'failed for https://shop.test/?token=[redacted]');
});

test('turns monotonic time into real time, per context', async t => {
  const { calls } = await read(t, [
    net({ url: 'https://shop.test/first', at: 250.4, time: 12.6 }),
    net({ url: 'https://shop.test/earlier-test', at: -5000 }),
  ], {
    '1-trace.trace': jsonl(context({ wallTime: WALL + 1000, monotonicTime: 90 })),
    '1-trace.network': jsonl(net({ url: 'https://shop.test/second', at: 90 - MONO + 500, time: -1 })),
    '2-trace.network': jsonl(net({ url: 'https://shop.test/no-clock' })),
    '3-trace.trace': jsonl({ version: 6, type: 'context-options', wallTime: WALL }, { type: 'before', callId: 'a', startTime: 40, wallTime: WALL + 5000 }),
    '3-trace.network': jsonl(net({ url: 'https://shop.test/old', at: 40 - MONO + 5 })),
  });
  assert.deepEqual(calls.map(c => [new URL(c.url).pathname, c.startedAt, c.durationMs]), [
    ['/no-clock', Date.parse('2020-01-01T00:00:00.000Z'), 10],
    ['/first', WALL + 250, 13],
    ['/second', WALL + 1500, null],
    ['/old', WALL + 5005, 10],
  ]);
});

test('finds out why a request sent by the test failed', async t => {
  const at = (ms: number) => MONO + ms;
  const { calls } = await read(t, [
    net({ url: 'https://shop.test/api/one', at: 11, status: -1, time: -1, type: null, extra: viaTest }),
    net({ url: 'https://shop.test/api/two', at: 12, status: -1, time: -1, type: null, extra: viaTest }),
    net({ url: 'https://shop.test/api/three', at: 500, status: -1, time: -1, type: null, extra: viaTest }),
  ], {
    '0-trace.trace': jsonl(context(),
      { type: 'before', callId: 'c1', startTime: at(10), class: 'APIRequestContext', method: 'fetch', params: { url: '/api/one' } },
      { type: 'before', callId: 'c2', startTime: at(10), class: 'APIRequestContext', method: 'fetch', params: { url: '/api/two' } },
      { type: 'before', callId: 'c3', startTime: at(499), class: 'APIRequestContext', method: 'fetch', params: { url: '/api/three' } },
      { type: 'after', callId: 'c1', endTime: at(20), error: { message: '\u001b[31mconnect ECONNREFUSED 127.0.0.1:1\u001b[39m\nCall log' } },
      { type: 'after', callId: 'c2', endTime: at(312), error: { message: 'Timeout 300ms exceeded.' } }),
  });
  assert.deepEqual(calls.map(c => [c.status, c.failure, c.durationMs]), [
    [null, 'connect ECONNREFUSED 127.0.0.1:1', 9], [null, 'Timeout 300ms exceeded.', 300], [null, 'No response was recorded', null],
  ]);
});

test('skips broken and unfamiliar entries', async t => {
  const odd = [
    '{"type":"resource-snapshot","snap', 'null', '[]', '7', {}, { type: 'resource-snapshot' }, { type: 'resource-snapshot', snapshot: { request: 'x', response: 4 } },
    { type: 'something-new', snapshot: net({}).snapshot }, net({ url: 'https://' }), net({ method: 'G E T' }),
    net({ url: 'https://shop.test/odd', status: 'x' as unknown as number, time: 'x' as unknown as number, post: 5 as unknown as object, content: { mimeType: 9, _file: {} }, extra: { startedDateTime: 5, _monotonicTime: null, _apiRequest: true } }),
    net({ url: 'https://shop.test/good' }),
  ];
  const { calls, truncated } = await read(t, odd);
  assert.deepEqual(calls.map(c => new URL(c.url).pathname), ['/good', '/odd']);
  assert.deepEqual([calls[1].status, calls[1].startedAt, calls[1].durationMs], [null, null, null]);
  assert.equal(truncated, true);
});

test('only refuses a file that is not a readable zip', async t => {
  const { dir } = await setup(t);
  const path = (name: string) => join(dir, name);
  await writeFile(path('text.zip'), 'not a zip at all');
  const whole = await readFile(await makeZip(path('whole.zip'), { '0-trace.network': jsonl(net({})) }));
  await writeFile(path('cut.zip'), whole.subarray(0, whole.length / 2));
  for (const name of ['text.zip', 'cut.zip', 'absent.zip']) await assert.rejects(readTraffic(path(name)), ImportError);
  assert.deepEqual(await readTraffic(await makeZip(path('other.zip'), { 'readme.txt': 'hello' })), { calls: [], truncated: false });

  // The zip's directory is intact, but the data inside is damaged.
  const damaged = Buffer.from(whole);
  damaged.fill(0xff, 60, 120);
  await writeFile(path('damaged.zip'), damaged);
  assert.deepEqual(await readTraffic(path('damaged.zip')), { calls: [], truncated: true });
});

test('keeps failures when there are too many calls or a line is too long', async t => {
  const many = Array.from({ length: 5000 }, (_, i) => net({ url: `https://shop.test/api/${i}`, at: i, status: i === 3 || i === 2500 ? 500 : 200 }));
  const { calls, truncated } = await read(t, many);
  assert.equal(calls.length, 500);
  assert.equal(truncated, true);
  assert.deepEqual(calls.filter(c => c.status === 500).map(c => new URL(c.url).pathname), ['/api/3', '/api/2500']);
  assert.equal(new URL(calls.at(-1)!.url).pathname, '/api/4999');

  const long = await read(t, [net({ url: 'https://shop.test/long', content: { text: 'x'.repeat(3 * 1024 * 1024) } }), net({ url: 'https://shop.test/after' })]);
  assert.deepEqual(long.calls.map(c => new URL(c.url).pathname), ['/after']);
  assert.equal(long.truncated, true);
});

test('suspects puts the worst and latest failures first', () => {
  const urls = (calls: ApiCall[], failedAt: number | null = 10_000) => suspects(calls, failedAt).map(c => c.url);
  assert.deepEqual(urls([
    call({ url: 'ok' }), call({ url: '404', status: 404, startedAt: 9900 }), call({ url: 'early 500', status: 500, startedAt: 2000 }),
    call({ url: 'late 503', status: 503, startedAt: 9000 }), call({ url: 'refused', status: null, failure: 'net::ERR_CONNECTION_REFUSED', startedAt: 5000 }),
    call({ url: 'after', status: 500, startedAt: 10_500 }),
  ]), ['late 503', 'refused', 'early 500', '404', 'after']);
  assert.deepEqual(urls([call({ url: 'undated', status: 500, startedAt: null }), call({ url: 'dated', status: 500 })]), ['dated', 'undated']);
  assert.equal(urls(Array.from({ length: 9 }, (_, i) => call({ url: `${i}`, status: 500 }))).length, 5);
  assert.deepEqual(urls(Array.from({ length: 9 }, () => call({ status: 500 }))).length, 1, 'one failing call that repeats is one suspect');
  assert.deepEqual(urls([call({}), call({ url: 'b' })]), []);
  assert.deepEqual(urls([], null), []);
});

test('suspects ignores failures that are expected or came good', () => {
  const none = (calls: ApiCall[], failedAt: number | null = 10_000) => assert.deepEqual(suspects(calls, failedAt), []);
  none([call({ status: 401 }), call({ url: 'https://shop.test/token', method: 'POST', startedAt: 1100 }), call({ startedAt: 1200 })]);
  none([call({ status: null, failure: 'net::ERR_ABORTED' })]);
  none([call({ status: null, failure: 'net::ERR_ABORTED', startedAt: 4000, durationMs: 6500 })]);
  none([call({ status: null, failure: 'net::ERR_FAILED (blocked by the test)' })]);
  none([call({ status: null, failure: 'No response was recorded', startedAt: 9500, durationMs: null })]);
  none([call({ status: null, failure: 'No response was recorded', durationMs: null })], null);

  const kept = (calls: ApiCall[]) => assert.equal(suspects(calls, 10_000).length, 1);
  kept([call({ startedAt: 500 }), call({ status: 401 })]);
  kept([call({ status: 503 }), call({ startedAt: 10_500 })]);
  kept([call({ status: 422, method: 'POST', requestBody: '{"card":"a"}' }), call({ method: 'POST', requestBody: '{"card":"b"}', startedAt: 2000 })]);
  kept([call({ status: null, failure: 'net::ERR_ABORTED', durationMs: 6000 })]);
  kept([call({ status: null, failure: 'No response was recorded', durationMs: null })]);
});

test('finds the payment failure in a real trace', async t => {
  const { dir, db, store } = await setup(t);
  const { id } = await store.import([{ path: join(samples, '6-nightly-1045-pipeline-artifact.zip'), name: 'nightly.zip' }], dir);
  const rows = db.prepare(`SELECT s.title, s.file, t.started_at, t.duration_ms, a.sha FROM attachments a JOIN attempts t ON t.id = a.attempt_id JOIN tests s ON s.id = t.test_id
    WHERE s.run_id = ? AND a.name = 'trace' AND a.sha IS NOT NULL ORDER BY a.id`).all(id) as { title: string; file: string; started_at: number; duration_ms: number; sha: string }[];
  const kinds = new Set<string>();
  assert.ok(rows.length > 10);
  for (const row of rows) {
    const { calls, truncated } = await readTraffic(store.attachmentPath(row.sha));
    const failedAt = row.started_at + row.duration_ms;
    assert.equal(truncated, false);
    assert.ok(calls.length, row.title);
    for (const c of calls) assert.ok(c.startedAt! >= row.started_at - 50 && c.startedAt! <= failedAt + 1000, `${row.title}: ${c.url} is outside its attempt`);
    const pay = calls.find(c => c.url.endsWith('/api/pay'));
    assert.deepEqual(suspects(calls, failedAt), pay ? [pay] : []);
    if (!pay) continue;
    kinds.add(pay.kind);
    assert.deepEqual([pay.method, pay.status, pay.contentType], ['POST', 503, 'application/json']);
    assert.match(pay.responseBody!, /payment gateway unavailable/);
  }
  assert.deepEqual([...kinds].sort(), ['page', 'test']);
});
