import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BuildStatus, Counts, CronCell, PipelineStatus, RunSummary } from '../shared/types.ts';
import { byDay, judge, pointsOf, runPoints, strip, type Point } from '../shared/rates.ts';

const c = (passed: number, failed = 0, flaky = 0): Counts => ({ passed, failed, flaky, skipped: 0 });
const build = (over: Partial<BuildStatus>) => ({ id: 1, number: '1', result: 'succeeded', finishedAt: 1, report: true, run: null, tests: null, url: 'u', ...over }) as BuildStatus;
const run = (id: string, startedAt: number, counts: Counts, links: string[] = []) => ({ id, name: id, startedAt, counts, links }) as RunSummary;
const point = (at: number, counts: Counts | null, state: Point['state'] = 'ok', key = `${at}${Math.random()}`): Point => ({ key, at, state, counts, text: '', label: '', runId: null, url: null });

test('judges a build by its tests when they’re known, and by its result when they aren’t', () => {
  const said = (b: Partial<BuildStatus>, mark = 95) => { const { state, text } = judge(build(b), mark); return [state, text]; };
  assert.deepEqual(said({ tests: c(97, 3) }), ['ok', '3 failed, 97% passed'], 'a build that carried on despite failures');
  assert.deepEqual(said({ tests: c(90, 10) }), ['bad', '10 failed, 90% passed'], 'DevOps calling it a success doesn’t make it one');
  assert.deepEqual(said({ result: 'failed', tests: c(97, 3) }), ['ok', '3 failed, 97% passed']);
  assert.deepEqual(said({ result: 'failed', tests: c(100) }), ['bad', 'Build failed'], 'something other than a test broke it');
  assert.deepEqual(said({ result: 'failed' }), ['unsure', 'Build failed']);
  assert.deepEqual(said({ result: 'failed' }, 100), ['bad', 'Build failed']);
  assert.deepEqual(said({}), ['ok', 'Succeeded']);
  assert.deepEqual(said({ result: 'canceled' }), ['unknown', 'Cancelled']);
});

test('puts builds and older imported runs in one line, oldest first', () => {
  const p = { id: 'p', passMark: 100, builds: [build({ id: 9, finishedAt: 900, tests: c(5, 5) }), build({ id: 8, finishedAt: 800, run: { id: 'eight', counts: c(4) } as BuildStatus['run'] })] } as PipelineStatus;
  const runs = [run('eight', 790, c(4), ['p']), run('seven', 700, c(3), ['p']), run('later', 850, c(1), ['p']), run('elsewhere', 600, c(1), ['q'])];
  assert.deepEqual(pointsOf(p, runs).map(x => [x.key, x.state]), [['seven', 'ok'], ['8', 'ok'], ['9', 'bad']]);
  assert.deepEqual(pointsOf(p, runs, 2).map(x => x.key), ['8', '9'], 'keeps the newest');
  assert.deepEqual(pointsOf({ ...p, builds: [] }, runs).map(x => x.key), ['seven', 'eight', 'later'], 'works before the first check');
  assert.deepEqual(runPoints(runs, 100, 1).map(x => x.key), ['later']);
});

test('adds up each pipeline’s newest build by the end of each day', () => {
  const now = new Date(2026, 5, 20, 12).getTime(), day = (n: number) => new Date(2026, 5, 20 - n, 9).getTime();
  const a = [point(day(2), c(10)), point(day(1), c(5, 5)), point(day(0), null, 'unknown')], b = [point(day(1), c(90))];
  assert.deepEqual(byDay([a, b], now, 4).map(d => [d.from, d.counts?.passed, d.counts?.failed]), [[0, undefined, undefined], [1, 10, 0], [2, 95, 5], [2, 95, 5]], 'a cancelled build changes nothing');
  assert.deepEqual(byDay([[...b, point(day(0), null, 'bad')]], now, 1)[0], { at: new Date(2026, 5, 20, 23, 59, 59, 999).getTime(), counts: null, from: 0 }, 'unknown results aren’t guessed from the day before');
  assert.equal(byDay([[point(day(15), c(1))]], now, 1)[0].from, 0, 'too old to say anything');
  const same = point(day(0), c(1), 'ok', 'same');
  assert.equal(byDay([[same], [same]], now, 1)[0].from, 1, 'two links to one build count once');
});

test('shortens a job’s history, and shows the runs it missed', () => {
  const of = (history: CronCell[] | null, status: 'ok' | 'late' = 'ok') => strip({ history, status });
  assert.deepEqual(of(['ok', 'none', 'ok', 'failed', 'none', 'none', 'unknown', 'failed', 'failed', 'failed', 'ok']), ['ok', 'mixed', 'none', 'failed', 'failed', 'ok']);
  assert.deepEqual(of(['ok', 'none', 'ok', 'none', 'ok', 'none', 'none', 'none', 'none', 'none'], 'late'), ['ok', 'ok', 'ok', 'missed', 'missed']);
  assert.deepEqual(of(['ok', 'none', 'none', 'none', 'ok', 'none', 'none', 'none', 'none', 'none'], 'late'), ['ok', 'none', 'ok', 'none', 'missed'], 'only when it was due');
  assert.deepEqual(of(['ok', 'none', 'none', 'none']), ['ok', 'none'], 'a healthy job missed nothing');
  assert.equal(of(null), null);
});
