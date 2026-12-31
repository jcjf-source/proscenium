import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { themes } from '../web/src/theme.ts';

const css = await readFile(new URL('../web/src/styles.css', import.meta.url), 'utf8');
const rules = [...css.slice(0, css.indexOf('* { box-sizing')).matchAll(/(:root[^{]*)\{([^}]*)\}/g)].map(([, on, body]) => ({ on, vars: [...body.matchAll(/--([\w-]+): ([^;]+);/g)] }));
/** The variables a palette ends up with: what's in :root, then whatever names the palette. */
const palette = (name: string) => Object.fromEntries(rules.filter(r => r.on.trim() === ':root' || r.on.includes(`'${name}'`)).flatMap(r => r.vars.map(v => [v[1], v[2]])));
const light = (hex: string) => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const full = (hex: string) => (hex.length === 4 ? `#${[...hex.slice(1)].map(c => c + c).join('')}` : hex);
const contrast = (a: string, b: string) => { const [x, y] = [light(full(a)), light(full(b))].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('every palette is offered, allowed before first paint, and has its own colours', async () => {
  const start = await readFile(new URL('../web/public/theme.js', import.meta.url), 'utf8');
  assert.deepEqual([...start.match(/\[([^\]]+)\]\.includes/)![1].matchAll(/'(\w+)'/g)].map(m => m[1]), Object.keys(themes));
  for (const name of Object.keys(themes)) if (name !== 'light') assert.ok(rules.some(r => r.on.trim() === `:root[data-theme='${name}']`), name);
});

test('text, marks and borders can be read in every palette', () => {
  const low: string[] = [];
  for (const name of Object.keys(themes)) {
    const p = palette(name), ends = (v: string) => v.match(/#[0-9a-f]{3,6}/gi)!;
    const need = (what: string, on: string, least: number) => { for (const b of p[on].startsWith('linear') ? ends(p[on]) : [p[on]]) { const c = contrast(p[what], b); if (c < least) low.push(`${name}: ${what} on ${on} ${c.toFixed(2)}, needs ${least}`); } };
    for (const on of ['bg', 'panel', 'bar']) for (const what of ['ink', 'ink-2', 'ink-3']) need(what, on, 4.5);
    need('ink-2', 'raise', 4.5); need('fail', 'bg', 4.5); need('flaky', 'bg', 4.5); need('on-fail', 'fail', 4.5); need('on-accent', 'accent', 4.5);
    need('field', 'bg', 3); need('idle-line', 'bg', 3); need('pass', 'bg', 3); need('accent', 'deep', 3); need('deep-fail', 'deep', 3); need('bright-fail', 'bright', 3); need('on-bright-fail', 'bright-fail', 3);
    for (const what of ['deep-ink', 'deep-ink-2']) need(what, 'deep', 4.5);
    for (const what of ['bright-ink', 'bright-ink-2']) need(what, 'bright', 4.5);
  }
  assert.deepEqual(low, []);
});
