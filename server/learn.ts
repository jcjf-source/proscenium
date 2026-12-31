import type { ChildProcess } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { askPlaywright, editorEnv } from './ask.ts';
import { repoTop, type Learned } from './environments.ts';
import { clean, locate, privateValues, RerunError, type RerunConfig } from './reruns.ts';

const KEEP = 10 * 60_000, AGAIN = 60_000, WAIT = 60_000;
const kept = new Map<string, { until: number; learned: Promise<Learned> }>();
/** Playwright, while it's being asked. */
export const learning = new Set<ChildProcess>();

/**
 * Loads a Playwright config as it is, with no environment chosen, to see its projects and which variables it reads.
 * That runs the project's own config code, as listing its tests does. No tests are loaded or run.
 */
export async function learn(config: string, { folder, base, always = {} }: RerunConfig): Promise<Learned> {
  const key = JSON.stringify([config, always, await stat(config).then(s => s.mtimeMs, () => 0)]), known = kept.get(key);
  if (known && Date.now() < known.until) return known.learned;
  const entry = { until: Date.now() + KEEP, learned: look(config, folder!, base, always) };
  entry.learned.then(l => { if (l.problem) entry.until = Date.now() + AGAIN; }, () => kept.delete(key));
  if (kept.size > 20) kept.clear();
  kept.set(key, entry);
  return entry.learned;
}

async function look(config: string, root: string, base: RerunConfig['base'], always: Record<string, string>): Promise<Learned> {
  const editor = editorEnv([root, dirname(config), await repoTop(root)]), reads = new Set<string>();
  let cli: string, problem: string | null = null;
  try { ({ cli } = await locate(config)); } catch (e) { if (e instanceof RerunError) return { projects: [], reads: [], vars: editor, problem: e.message }; throw e; }
  // Some configs only load from the top of the project.
  for (const cwd of new Set([dirname(config), root])) {
    const { answer, said, read } = await askPlaywright<{ projects: Learned['projects']; vars: Record<string, string> }>({ cli, config, cwd, env: { ...base, ...editor, ...always }, reporter: 'ask-reporter.mjs', args: ['proscenium-only-reads-the-config'], wait: WAIT, running: learning, record: true });
    for (const name of read) reads.add(name);
    if (Array.isArray(answer?.projects)) return { projects: answer.projects, reads: [...reads], vars: { ...editor, ...answer.vars }, problem: null };
    const secrets = [...Object.values(always), ...Object.values(editor)].filter(v => v.length >= 6).concat(await privateValues(root, ''));
    problem ??= said.join('').split(/\r?\n/).map(l => clean(l, secrets)).find(l => l.trim())?.trim() ?? 'It stopped without saying why.';
  }
  return { projects: [], reads: [...reads], vars: editor, problem };
}
