import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { samples } from './helpers.ts';

const manifest = JSON.parse(await readFile(join(samples, 'manifest.json'), 'utf8')) as { name: string; branch: string; files: string[]; startedAt: string }[];

/** Answers like Azure DevOps, serving the sample reports as pipeline artifacts. */
export function fakeAdo(origin = 'https://dev.azure.com', download?: (file: string, signal?: AbortSignal | null) => Response | undefined | Promise<Response | undefined>) {
  const log: { url: string; authorization: string | null }[] = [];
  const builds = manifest.map((m, i) => ({
    id: 500 + i, buildNumber: `20261231.${i + 1}`, definition: i === 4 ? { id: 3, name: 'PR checks' } : { id: 1, name: 'Nightly UI tests' }, result: i > 3 || i === 2 ? 'failed' : 'succeeded',
    sourceBranch: i === 4 ? 'refs/pull/318/merge' : 'refs/heads/main', sourceVersion: 'a'.repeat(40), finishTime: m.startedAt, triggerInfo: i === 4 ? { 'pr.number': '318', 'pr.sourceBranch': 'refs/heads/feature/product-page' } : {},
    files: m.files,
  }));
  const plain = { ...builds[0], id: 600, buildNumber: '20261231.9', definition: { id: 2, name: 'Deploy' }, files: [] as string[] };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  const handler = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    log.push({ url: url.href, authorization: new Headers(init?.headers).get('authorization') });
    if (!new Headers(init?.headers).get('authorization')) return new Response('<html>Sign in</html>', { status: 203, headers: { 'content-type': 'text/html' } });
    const file = url.pathname.match(/\/_download\/(.+)$/);
    const special = file && await download?.(file[1], init?.signal);
    if (special) return special;
    if (file) return file[1] === 'drop' ? new Response(await readFile(join(samples, 'empty.zip')).catch(() => Buffer.from('504b0506' + '00'.repeat(18), 'hex'))) : new Response(await readFile(join(samples, file[1])));
    const path = url.pathname.split('/_apis/')[1] ?? '';
    const one = path.match(/^build\/builds\/(\d+)(\/artifacts)?$/);
    if (one) {
      const b = [...builds, plain].find(x => x.id === Number(one[1]));
      if (!b) return json({ message: 'no' }, 404);
      if (!one[2]) return json(b);
      return json({ value: [
        { name: 'drop', resource: { type: 'PipelineArtifact', downloadUrl: `${origin}/_download/drop`, properties: { artifactsize: '900000000' } } },
        ...b.files.map((f, i) => ({ name: f.includes('html') ? 'playwright-report' : `blob-report-${i + 1}`, resource: { type: 'PipelineArtifact', downloadUrl: `${origin}/_download/${f}`, properties: { artifactsize: '600000' } } })),
      ] });
    }
    // Published results: a run whose failures were looked into, one with only totals, and none for the rest.
    if (path === 'test/runs') return json({ value: ({ '505': [{ totalTests: 100, passedTests: 95, unanalyzedTests: 1, runStatistics: [{ outcome: 'Passed', count: 95 }, { outcome: 'Failed', count: 3 }, { outcome: 'NotExecuted', count: 2 }] }], '504': [{ totalTests: 10, passedTests: 4, unanalyzedTests: 6 }, { totalTests: 10, passedTests: 10, unanalyzedTests: 0 }] } as Record<string, unknown[]>)[url.searchParams.get('buildUri')!.split('/').pop()!] ?? [] });
    if (path === 'build/builds') return json({ value: [...builds, plain].reverse() });
    if (path === 'build/definitions') return json({ value: [{ id: 1, name: 'Nightly UI tests', path: '\\', latestCompletedBuild: { id: 505, buildNumber: 'x', finishTime: '2026-12-30T01:00:00Z' } }, { id: 2, name: 'Deploy', path: '\\Ops\\Live' }, { id: 3, name: 'PR checks', path: '\\', latestCompletedBuild: { id: 504, buildNumber: 'x', finishTime: '2026-12-31T01:00:00Z' } }] });
    if (path.startsWith('build/definitions/')) return json({ name: 'Nightly UI tests' });
    if (path.startsWith('git/repositories/')) return json({ id: 'guid-1', name: 'ui-tests' });
    return json({ message: 'no' }, 404);
  };
  return { fetch: handler as typeof fetch, log };
}
