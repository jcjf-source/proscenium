import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { parseExpression } from '@babel/parser';
import { stopTree } from './reruns.ts';

/** Starts the project's own Playwright with one of our reporters, and waits for what it passes back. */
export function askPlaywright<T>(o: { cli: string; config: string; cwd: string; env: Record<string, string | undefined>; reporter: string; args: string[]; wait: number; running: Set<ChildProcess>; /** Also notes which variables the project's code reads. */ record?: boolean }): Promise<{ answer: Partial<T> | null; said: string[]; read: string[] }> {
  return new Promise((done, fail) => {
    const said: string[] = [];
    let answer: Partial<T> | null = null, read = '';
    const child = spawn(process.execPath, [...(o.record ? ['--require', join(import.meta.dirname, 'env-recorder.cjs')] : []), o.cli, 'test', ...o.args, '--list', `--config=${o.config}`, `--reporter=${join(import.meta.dirname, o.reporter)}`], { cwd: o.cwd, env: { ...o.env, FORCE_COLOR: '0' }, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe', 'ipc', ...(o.record ? ['pipe' as const] : [])] });
    (child.stdio[4] as Readable | undefined)?.setEncoding('utf8').on('data', (t: string) => { read += t; }).on('error', () => {});
    o.running.add(child);
    const timer = setTimeout(() => { said.unshift(`It took more than ${o.wait === 60_000 ? 'a minute' : `${o.wait / 60_000} minutes`}, so it was stopped.\n`); stopTree(child); }, o.wait);
    child.on('message', m => { answer = m as Partial<T>; });
    for (const s of [child.stdout!, child.stderr!]) s.setEncoding('utf8').on('data', (t: string) => { if (said.length < 200) said.push(t); });
    child.on('error', e => { clearTimeout(timer); o.running.delete(child); fail(e); });
    child.on('close', () => { clearTimeout(timer); o.running.delete(child); done({ answer, said, read: read.split('\n').filter(n => /^\w+$/.test(n)) }); });
  });
}

/** Variables VS Code gives Playwright, from "playwright.env" in the workspace's settings. */
export function editorEnv(folders: string[]): Record<string, string> {
  for (const folder of new Set(folders)) {
    const path = join(folder, '.vscode', 'settings.json');
    if (!existsSync(path)) continue;
    // It allows comments, so it's read as code.
    try {
      const top: any = parseExpression(readFileSync(path, 'utf8').replace(/^\ufeff/, ''));
      const turn = (n: any): any => (n.type === 'ObjectExpression' ? Object.fromEntries(n.properties.map((p: any) => [p.key.value ?? p.key.name, turn(p.value)])) : n.type === 'ArrayExpression' ? n.elements.map(turn) : n.value);
      const env = turn(top)?.['playwright.env'];
      if (env && typeof env === 'object') return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
    } catch { /* it isn't readable, so there's nothing to use */ }
  }
  return {};
}
