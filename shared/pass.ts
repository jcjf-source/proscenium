import type { Counts } from './types.ts';

/** The share of tests that passed, out of 100. A retry that worked counts, and skipped tests don't. Null when nothing ran. */
export function passRate(c: Counts): number | null {
  const good = c.passed + c.flaky, ran = good + c.failed;
  return ran ? (good / ran) * 100 : null;
}
export const meetsMark = (c: Counts, mark: number) => (passRate(c) ?? 100) >= mark;
/** Rounded down, so a rate just under the mark never reads as if it reached it. */
export const rateText = (rate: number) => `${Math.floor(rate * 10 + 1e-6) / 10}%`;
