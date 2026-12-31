import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Archive } from '../server/archive.ts';
import { getRun, getTest, listRuns } from '../server/queries.ts';
import { jsonReport, makeZip, samples, setup } from './helpers.ts';
import { Rules } from '../server/rules.ts';

const book = new Rules(null).book();

const manifest = JSON.parse(await readFile(join(samples, 'manifest.json'), 'utf8')) as { name: string; files: string[] }[];
const sample = (name: string) => manifest.find(m => m.name === name)!.files.map(f => ({ path: join(samples, f), name: f }));

test('merges blob shards into one run', async t => {
  const { dir, db, store } = await setup(t);
  const { id } = await store.import(sample('PR 318: product page'), dir);
  const { run, tests, causes } = getRun(db, id, book)!;
  assert.equal(run.source, 'blob');
  assert.deepEqual(run.counts, { passed: 45, failed: 6, flaky: 2, skipped: 4 });
  assert.equal(tests.length, 57);
  assert.equal(causes[0].testIds.length, 6);
  assert.match(causes[0].headline, /Couldn’t click getByRole\('button', \{ name: 'Add to basket' \}\)/);
  const detail = getTest(db, causes[0].testIds[0], book)!;
  assert.equal(detail.attempts.length, 2);
  const names = detail.attempts[1].attachments.filter(a => !a.missing).map(a => a.name);
  assert.ok(names.includes('trace') && names.includes('screenshot'), names.join());
});

test('reads an HTML report from a zip, with its attachments', async t => {
  const { dir, db, store } = await setup(t);
  const { id } = await store.import(sample('Nightly 1043'), dir);
  const { run, tests, causes } = getRun(db, id, book)!;
  assert.equal(run.source, 'html');
  assert.equal(tests.length, 57);
  assert.ok(run.counts.failed > 0);
  const detail = getTest(db, causes[0].testIds[0], book)!;
  assert.ok(detail.attempts[0].attachments.length > 0);
  assert.ok(detail.attempts[0].attachments.every(a => !a.missing));
});

test('finds blob reports nested inside a pipeline artifact', async t => {
  const { dir, db, store } = await setup(t);
  const { id } = await store.import(sample('Nightly 1045'), dir);
  const { run, tests, causes } = getRun(db, id, book)!;
  assert.equal(run.source, 'blob');
  assert.equal(tests.length, 57);
  assert.equal(run.counts.failed, 10);
  assert.ok(causes.length < run.counts.failed);
});

test('gives a test the same identity and cause in blob and HTML reports', async t => {
  const { dir, db, store } = await setup(t);
  const a = await store.import(sample('Nightly 1042'), dir, { startedAt: 1000 });
  const b = await store.import(sample('Nightly 1043'), dir, { startedAt: 2000 });
  const later = getRun(db, b.id, book)!;
  const shared = getRun(db, a.id, book)!.causes[0].fingerprint;
  const cause = later.causes.find(c => c.fingerprint === shared)!;
  assert.deepEqual(cause.history.map(h => h.count > 0), [true, true]);
  assert.equal(cause.isNew, false);
  assert.equal(later.causes.find(c => c.fingerprint !== shared)!.isNew, true);
  assert.equal(getTest(db, cause.testIds[0], book)!.history.length, 2);
});

test('reads JSON in a zip, resolves attachments, redacts secrets and ignores local paths', async t => {
  const { dir, db, store } = await setup(t);
  const path = await makeZip(join(dir, 'r.zip'), { 'drop/results.json': JSON.stringify(jsonReport()), 'drop/test-results/a-thing/shot.png': 'png-bytes', 'drop/other.json': '{"hello":1}' });
  const { id } = await store.import([{ path, name: 'r.zip' }], dir);
  const { run, tests } = getRun(db, id, book)!;
  assert.equal(run.branch, 'main');
  assert.deepEqual(tests[0].path, ['Group']);
  const [attempt] = getTest(db, tests[0].id, book)!.attempts;
  assert.deepEqual(attempt.attachments.map(a => a.missing), [false, true]);
  assert.doesNotMatch(JSON.stringify(attempt), /hunter2|abcdefghijklmnop/);
  assert.match(run.warnings[0], /1 attachment was listed/);
});

test('uses one format when an artifact holds several', async t => {
  const { dir, db, store } = await setup(t);
  const [html] = sample('Nightly 1043');
  const path = await makeZip(join(dir, 'both.zip'), { 'results.json': JSON.stringify(jsonReport()), 'html.zip': { path: html.path } });
  const { id } = await store.import([{ path, name: 'both.zip' }], dir);
  assert.equal(getRun(db, id, book)!.run.source, 'html');
  assert.match(getRun(db, id, book)!.run.warnings.join(), /ignored 1 other report/);
});

test('merges shards recorded in different folders', async t => {
  const { dir, db, store } = await setup(t);
  const files = sample('Nightly 1041');
  const zip = await Archive.open(files[1].path, 'x');
  const contents: Record<string, Buffer> = {};
  for (const e of zip.entries) contents[e.fileName] = await zip.read(e);
  zip.close();
  const name = Object.keys(contents).find(n => n.endsWith('.jsonl'))!;
  const moved = contents[name].toString('utf8').replace(/"rootDir":"[^"]*"/g, '"rootDir":"D:\\\\\\\\agent\\\\\\\\tests"');
  assert.notEqual(moved, contents[name].toString('utf8'));
  contents[name] = Buffer.from(moved);
  const path = await makeZip(join(dir, 'moved.zip'), contents);
  const { id } = await store.import([files[0], { path, name: 'moved.zip' }], dir);
  const { run, tests } = getRun(db, id, book)!;
  assert.equal(tests.length, 57);
  assert.match(run.warnings.join(), /different folders/);
  assert.ok(tests.every(x => /^[a-z]+\.spec\.ts$/.test(x.file)), tests.map(x => x.file).join());
});

test('refuses a zip whose entries escape the folder', async t => {
  const { dir, store } = await setup(t);
  const path = await makeZip(join(dir, 'evil.zip'), { 'report.jsonl': '{}', 'resources/aa/bb/x.txt': 'owned' });
  const bytes = await readFile(path);
  const evil = Buffer.from(bytes.toString('latin1').replaceAll('resources/aa/bb/x.txt', '../../../../../../x.txt'.slice(0, 21)), 'latin1');
  await writeFile(path, evil);
  await assert.rejects(store.import([{ path, name: 'evil.zip' }], dir), /evil\.zip can’t be read as a zip/);
});

test('explains files it can’t use, and leaves no run behind', async t => {
  const { dir, db, store } = await setup(t);
  const put = async (name: string, body: string) => { await writeFile(join(dir, name), body); return [{ path: join(dir, name), name }]; };
  const zip = async (name: string, files: Record<string, string>) => [{ path: await makeZip(join(dir, name), files), name }];
  await assert.rejects(store.import(await put('notes.txt', 'hello'), dir), /isn’t a zip, HTML or JSON file/);
  await assert.rejects(store.import(await put('cut.json', '{"suites": ['), dir), /isn’t valid JSON/);
  await assert.rejects(store.import(await put('page.html', '<html></html>'), dir), /isn’t a Playwright HTML report/);
  await assert.rejects(store.import(await put('cut.zip', 'PK\u0003\u0004nope'), dir), /can’t be read as a zip/);
  await assert.rejects(store.import(await zip('empty.zip', { 'readme.md': 'x' }), dir), /No Playwright report found/);
  await assert.rejects(store.import(await zip('trace.zip', { 'trace.trace': 'x' }), dir), /single trace/);
  await assert.rejects(store.import(await zip('future.zip', { 'report.jsonl': '{"method":"onBlobReportMetadata","params":{"version":999}}\n' }), dir), /newer Playwright/);
  assert.equal(listRuns(db).length, 0);
});

test('deleting a run keeps files another run still uses', async t => {
  const { dir, db, store } = await setup(t);
  await mkdir(join(dir, 'w'));
  const path = await makeZip(join(dir, 'r.zip'), { 'results.json': JSON.stringify(jsonReport()), 'test-results/a-thing/shot.png': 'png-bytes' });
  const a = await store.import([{ path, name: 'r.zip' }], join(dir, 'w'));
  const b = await store.import([{ path, name: 'r.zip' }], join(dir, 'w'));
  const sha = String(db.prepare('SELECT sha FROM attachments WHERE sha IS NOT NULL').get()!.sha);
  await store.remove([a.id]);
  assert.ok(existsSync(store.attachmentPath(sha)));
  await store.remove([b.id]);
  assert.ok(!existsSync(store.attachmentPath(sha)));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM attempts').get()!.n, 0);
});
