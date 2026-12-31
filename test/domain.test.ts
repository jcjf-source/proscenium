import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { affected, amounts, compared, rulesFor, ukDate, type TestText } from '../server/domain.ts';
import { AREAS, CHANGES, CHECKED } from '../server/rulebook.ts';
import { parseOwn, Rules } from '../server/rules.ts';

const book = new Rules(null).book();
const on = (day: string) => Date.parse(`${day}T12:00:00Z`);
const test = (file: string, title: string, message: string | null = null): TestText => ({ file, path: [], title, message });
const run = (day: string, ...tests: [TestText, string?][]) => affected(book, tests.map(([t, outcome = 'failed'], id) => ({ ...t, id, outcome })), on(day));
const areas = (t: TestText) => run('2026-12-01', [t]).areas.map(a => a.id);
const note = (day: string, t: TestText) => run(day, [t]).notes[0];
const values = (expected: string, received: string) => `Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: ${expected}\nReceived: ${received}`;

describe('the rulebook', () => {
  it('has a source for every rule and figures whose dates run in order', () => {
    const ids = AREAS.flatMap(a => a.rules.map(r => r.id));
    assert.equal(new Set(ids).size, ids.length);
    for (const r of AREAS.flatMap(a => a.rules)) {
      assert.match(r.source.url, /^https:\/\/(www\.gov\.uk|handbook\.fca\.org\.uk|www\.fca\.org\.uk|www\.legislation\.gov\.uk|www\.fscs\.org\.uk|www\.thetakeoverpanel\.org\.uk)\//);
      for (const f of r.figures ?? []) for (const [i, p] of f.periods.entries()) {
        if (p.from && p.to) assert.ok(p.from < p.to, `${f.name} ${p.text}`);
        const next = f.periods[i + 1];
        if (next) assert.equal(Date.parse(next.from!) - Date.parse(p.to!), 86_400_000, `${f.name} has a gap or overlap after ${p.text}`);
      }
    }
    for (const c of CHANGES) assert.ok(AREAS.some(a => a.id === c.area) && c.on > CHECKED);
  });
});

describe('matching tests to areas', () => {
  it('reads names however they are written', () => {
    for (const name of ['isa-allowance.spec.ts', 'openIsaAccount.spec.ts', 'openISAAccount.spec.ts', 'my_ISAs.spec.ts', 'JISA/pay-in.spec.ts']) assert.deepEqual(areas(test(name, 'works')), ['isas'], name);
    assert.deepEqual(areas(test('x.spec.ts', 'takes money from a SIPP')), ['pensions']);
    assert.deepEqual(areas(test('x.spec.ts', 'shows T+2 on the confirmation')), ['dealing']);
    assert.deepEqual(areas(test('x.spec.ts', 'lists annuities')), ['pensions']);
  });
  it('uses the error when the name says nothing', () => {
    assert.deepEqual(areas(test('x.spec.ts', 'loads', 'Error: 500 from /api/isa/transfers')), ['isas']);
  });
  it('leaves lookalikes alone', () => {
    for (const name of ['pays by visa', 'greets Lisa', 'disables the button', 'recipe for bread', 'buys a tent and pays for the order', 'opens a class', 'bed and breakfast booking', 'sends a complaint', 'x aml y']) assert.deepEqual(areas(test('shop.spec.ts', name)), [], name);
    assert.deepEqual(areas(test('x.spec.ts', 'opens a LISA')), ['isas']);
  });
  it('counts everyday words only in a run that is clearly for an investment platform', () => {
    const withdrawal: [TestText, string?] = [test('cash.spec.ts', 'makes a withdrawal')];
    assert.deepEqual(run('2026-12-01', withdrawal).areas, []);
    const { areas: [money] } = run('2026-12-01', withdrawal, [test('isa.spec.ts', 'opens an ISA'), 'passed']);
    assert.deepEqual([money.id, money.failed, money.total], ['client-money', 1, 1]);
  });
  it('puts the most serious first and counts every test in the area', () => {
    const { areas: list } = run('2026-12-01', [test('complaints.spec.ts', 'sends a final response')], [test('dividend.spec.ts', 'a')], [test('dividend.spec.ts', 'b'), 'flaky'], [test('dividend.spec.ts', 'c'), 'passed'], [test('client-money.spec.ts', 'pays in client money')]);
    assert.deepEqual(list.map(a => [a.id, a.failed, a.flaky, a.total]), [['client-money', 1, 0, 1], ['income', 1, 1, 3], ['service', 1, 0, 1]]);
  });
  it('picks the rules a test is about', () => {
    const found = rulesFor(book, { ...test('isa/transfer.spec.ts', 'transfers a cash ISA'), outcome: 'failed' }, true, on('2026-12-01'));
    assert.ok(found.areas[0].rules.some(r => r.id === 'isa-transfer'));
    assert.equal(found.areas[0].rules.length + found.areas[0].more, AREAS.find(a => a.id === 'isas')!.rules.length);
  });
});

describe('reading amounts', () => {
  it('finds amounts but not years, dates, times or ids', () => {
    assert.deepEqual(amounts('£20,000 or £1.50, 10.75% and 60000').map(a => [a.value, a.unit]), [[20000, '£'], [1.5, '£'], [10.75, '%'], [60000, null]]);
    assert.deepEqual(amounts('£20k and £1.2m').map(a => a.value), [20000, 1200000]);
    assert.deepEqual(amounts('tax year 2026/27, 2026-04-06, 06/04/2026, 10:30, 2027, order-12345, a1b2, v1.2.3, 2026 to 2027'), []);
  });
  it('keeps only what differs', () => {
    const { expected, received } = compared(values('"£5,000 of £20,000 left"', '"£4,000 of £20,000 left"'));
    assert.deepEqual([expected.map(a => a.value), received.map(a => a.value)], [[5000], [4000]]);
  });
  it('reads object differences and locators', () => {
    const diff = compared('Error: expect(received).toEqual(expected)\n\n- Expected  - 1\n+ Received  + 1\n\n  Object {\n-   "limit": 20000,\n+   "limit": 15000,\n  }');
    assert.deepEqual([diff.expected[0].value, diff.received[0].value], [20000, 15000]);
    assert.equal(compared("Error: expect(locator).toBeVisible() failed\n\nLocator: getByText('£12,300')\nExpected: visible\nReceived: <element(s) not found>").expected[0].value, 12300);
  });
});

describe('checking figures', () => {
  const allowance = (expected: string, received: string) => test('isa.spec.ts', 'shows the ISA allowance', values(expected, received));
  const exempt = (expected: string, received: string) => test('cgt.spec.ts', 'shows the CGT annual exempt amount', values(expected, received));
  it('says when the expected figure is right', () => {
    const n = note('2026-12-01', allowance('"£20,000"', '"£15,000"'))!;
    assert.equal(n.kind, 'app-differs');
    assert.equal(n.text, '£20,000 is the ISA allowance on the day of this run. The app gave £15,000.');
    assert.equal(note('2026-12-01', allowance('20000', '15000'))!.kind, 'app-differs');
  });
  it('says when the test is out of date', () => {
    const n = note('2026-12-01', exempt('"£12,300"', '"£3,000"'))!;
    assert.equal(n.kind, 'test-old');
    assert.equal(n.text, 'It expects £12,300, which was the capital gains exempt amount until 5 April 2023. It’s been £3,000 since 6 April 2024, which is what the app gave.');
  });
  it('says when the app is out of date', () => {
    assert.equal(note('2026-12-01', exempt('"£3,000"', '"£12,300"'))!.kind, 'app-old');
  });
  it('changes its answer on 6 April, UK time', () => {
    const rate = test('dividend.spec.ts', 'shows the basic dividend rate', values('"10.75%"', '"8.75%"'));
    assert.equal(note('2026-04-05', rate)!.kind, 'test-early');
    assert.equal(note('2026-04-06', rate)!.kind, 'app-old');
    assert.equal(ukDate(Date.parse('2026-04-05T23:30:00Z')), '2026-04-06');
  });
  it('knows about the cash ISA limit that was dropped', () => {
    assert.equal(note('2026-12-01', test('isa.spec.ts', 'shows the cash ISA limit', values('"£12,000"', '"£20,000"')))!.kind, 'test-dropped');
  });
  it('reads percentages written as fractions', () => {
    assert.equal(note('2026-12-01', test('dividend.spec.ts', 'uses the basic dividend rate', values('0.0875', '0.1075')))!.kind, 'test-old');
  });
  it('stays quiet when it can’t be sure', () => {
    const quiet: [string, TestText][] = [
      ['2026-12-01', allowance('"£1,234"', '"£20,000"')],
      ['2026-12-01', test('isa.spec.ts', 'x', 'Error: expect(received).not.toBe(expected)\n\nExpected: not "£20,000"')],
      ['2026-12-01', test('isa.spec.ts', 'lists 18 accounts', values('18', '17'))],
      ['2026-12-01', test('pension.spec.ts', 'x', values('"£10,000"', '"£9,000"'))],
      ['2030-12-01', allowance('"£20,000"', '"£25,000"')],
      ['2026-12-01', test('shop.spec.ts', 'shows the total', values('"£20,000"', '"£15,000"'))],
    ];
    for (const [day, t] of quiet) assert.equal(note(day, t), undefined, `${t.title} ${t.message}`);
  });
});

describe('your own rules', () => {
  const read = (rules: object[]) => parseOwn(JSON.stringify({ rules }), book.areas, 'my-rules.json');
  const fee = { title: 'Platform fee', area: 'Costs and charges', words: ['our fee'], rule: 'We charge a fee.', figures: [{ name: 'Platform fee', value: '0.40%', from: '2027-04-06' }, { name: 'Platform fee', value: '0.45%' }] };

  it('joins a built-in area or makes a new one', () => {
    const r = read([fee, { title: 'Bonus', area: 'Refer a friend', words: ['referral'], rule: 'Both get £50.' }]);
    assert.deepEqual([r.count, r.problems], [2, []]);
    const rule = r.areas.find(a => a.id === 'charges')!.rules[0].rule;
    assert.deepEqual(rule.figures[0].periods.map(p => [p.text, p.from, p.to]), [['0.45%', null, '2027-04-05'], ['0.40%', '2027-04-06', null]]);
    assert.equal(r.areas.at(-1)!.name, 'Refer a friend');
    assert.equal(book.areas.find(a => a.id === 'charges')!.rules.some(x => x.rule.own), false);
  });
  it('explains each mistake and keeps the rest', () => {
    const r = read([fee, {}, { title: 'A' }, { ...fee, title: 'B', words: [] }, { ...fee, title: 'C', figures: [{ name: 'Fee', value: 'lots' }] }, { ...fee, title: 'D', figures: [{ name: 'Fee', value: '£5', from: '2027-02-30' }] }, { ...fee, title: 'E', link: 'javascript:alert(1)' }]);
    assert.equal(r.count, 1);
    assert.equal(r.problems.length, 6);
    assert.match(r.problems[3], /“C” has a value for Fee/);
  });
  it('points at the line of a typing mistake', () => {
    const { problems } = parseOwn('{\n  "rules": [\n    { "title": "A" }\n    { "title": "B" }\n  ]\n}', book.areas, 'my-rules.json');
    assert.match(problems[0], /line 4/);
  });
  it('makes a starter file that works, never replaces it, and notices edits', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'proscenium-rules-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'team', 'my-rules.json');
    const rules = new Rules(path);
    assert.equal(rules.book().view.own.exists, false);
    await rules.createStarter();
    assert.deepEqual([rules.book().view.own.count, rules.book().view.own.problems], [2, []]);
    await writeFile(path, `\uFEFF${JSON.stringify({ rules: [fee] })}`);
    await rules.createStarter();
    assert.equal(rules.book().view.own.count, 1);
    assert.match(await readFile(path, 'utf8'), /We charge a fee/);
    const mine = new Rules(path).book();
    const found = affected(mine, [{ ...test('x.spec.ts', 'takes our fee', values('"0.40%"', '"0.45%"')), id: 1, outcome: 'failed' }], on('2026-12-01'));
    assert.equal(found.notes[0].kind, 'test-early');
  });
});
