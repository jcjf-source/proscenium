import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { Docs, fromError } from '../server/docs.ts';
import { getRun } from '../server/queries.ts';
import { Rules } from '../server/rules.ts';
import { samples, setup } from './helpers.ts';
import type { ApiOperation } from '../shared/types.ts';

const pay: ApiOperation = { id: 'a', method: 'POST', path: '/api/pay', title: 'Take a payment', page: 4, text: 'Takes a payment.', statuses: [{ code: 201, text: 'Paid' }, { code: 503, text: 'The gateway is down. Try again later.' }] };

test('matches a failing call to the document for that system, and no other', async t => {
  const { db, dir, store } = await setup(t);
  const add = db.prepare("INSERT INTO api_docs (id, name, title, hosts, pages, added_at, warnings, operations) VALUES (?, ?, NULL, ?, 9, ?, '[]', ?)");
  add.run('other', 'other.pdf', '["api.partner.test"]', 2, JSON.stringify([pay]));
  const file = '6-nightly-1045-pipeline-artifact.zip';
  const { id } = await store.import([{ path: join(samples, file), name: file }], dir);
  const { tests, causes } = getRun(db, id, new Rules(null).book())!;
  const docs = new Docs(store);
  const failing = [];
  for (const cause of causes) for (const testId of cause.testIds) {
    const found = (await docs.calls(testId, 0))!;
    const suspect = found.calls.find(c => c.suspect && c.url.endsWith('/api/pay'));
    if (suspect) failing.push({ testId, suspect });
  }
  assert.ok(failing.length, 'the sample has a failed payment call');
  const [{ testId, suspect }] = failing;
  assert.equal(suspect.status, 503);
  assert.equal(suspect.doc, null);

  docs.setHosts('other', suspect.url);
  const known = (await docs.calls(testId, 0))!.calls.find(c => c.suspect)!;
  assert.equal(known.doc!.operation!.title, 'Take a payment');
  assert.match(known.doc!.says!, /gateway is down/);
  assert.equal((await docs.calls(tests[0].id, 99)), null);

  db.prepare('UPDATE api_docs SET operations = ?').run('[]');
  assert.deepEqual((await docs.calls(testId, 0))!.calls.find(c => c.suspect)!.doc, { id: 'other', name: 'other.pdf', operation: null, says: null });
});

test('reads addresses the way people paste them', async t => {
  const { db, store } = await setup(t);
  db.prepare("INSERT INTO api_docs (id, name, title, hosts, pages, added_at, warnings, operations) VALUES ('x', 'x.pdf', NULL, '[]', 1, 1, '[]', '[]')").run();
  const docs = new Docs(store);
  docs.setHosts('x', 'https://api.example.com/v1, API.test.example.com\nlocalhost:8080');
  assert.deepEqual(docs.list()[0].hosts, ['api.example.com', 'api.test.example.com', 'localhost:8080']);
  assert.throws(() => docs.setHosts('x', 'not/ok here!'), /isn’t a web address/);
});

test('finds a call named in an error when there is no trace', () => {
  const call = fromError('Error: apiRequestContext.post: 503 Service Unavailable\n  POST https://api.example.test/v1/withdrawals?token=abc');
  assert.deepEqual([call!.method, call!.status, call!.url], ['POST', 503, 'https://api.example.test/v1/withdrawals']);
  assert.equal(fromError('Error: page.goto: Timeout\nhttps://shop.example.test/'), null);
  assert.equal(fromError('Error: expected 1, received 2'), null);
});
