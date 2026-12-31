import assert from 'node:assert/strict';
import { test } from 'node:test';
import { latestAttempts, rankArtifacts } from '../server/ado.ts';
import { fileUrl, parseAdoLink, parseRepo, splitList } from '../server/links.ts';

test('reads the Azure DevOps links people actually copy', () => {
  const cloud = 'https://dev.azure.com/org';
  for (const [text, base, project, target] of [
    ['https://dev.azure.com/org/My%20Project', cloud, 'My Project', { kind: 'project' }],
    ['org/proj', cloud, 'proj', { kind: 'project' }],
    ['dev.azure.com/org/proj/_build', cloud, 'proj', { kind: 'project' }],
    ['https://dev.azure.com/org/proj/_build?definitionId=12&_a=summary', cloud, 'proj', { kind: 'pipeline', id: 12 }],
    ['https://dev.azure.com/org/proj/_build/results?buildId=99&view=artifacts&pathAsName=false&type=publishedArtifacts', cloud, 'proj', { kind: 'build', id: 99 }],
    ['https://dev.azure.com/org/proj/_build/results?buildId=99&view=ms.vss-test-web.build-test-results-tab', cloud, 'proj', { kind: 'build', id: 99 }],
    ['https://org@dev.azure.com/org/proj/_git/ui-tests', cloud, 'proj', { kind: 'repo', name: 'ui-tests' }],
    ['https://dev.azure.com/org/_git/ui-tests', cloud, 'ui-tests', { kind: 'repo', name: 'ui-tests' }],
    ['https://dev.azure.com/org/proj/_git/ui-tests/pullrequest/318?_a=files', cloud, 'proj', { kind: 'pull', id: 318 }],
    ['git@ssh.dev.azure.com:v3/org/proj/ui-tests', cloud, 'proj', { kind: 'repo', name: 'ui-tests' }],
    ['https://org.visualstudio.com/proj/_build?definitionId=3', 'https://org.visualstudio.com', 'proj', { kind: 'pipeline', id: 3 }],
    ['https://org.visualstudio.com/DefaultCollection/proj/_build', 'https://org.visualstudio.com/DefaultCollection', 'proj', { kind: 'project' }],
    ['https://tfs.corp.test/tfs/Main/proj/_build?definitionId=3', 'https://tfs.corp.test/tfs/Main', 'proj', { kind: 'pipeline', id: 3 }],
  ] as const) {
    const link = parseAdoLink(text);
    assert.deepEqual([link.base, link.project, link.target], [base, project, target], text);
  }
  assert.throws(() => parseAdoLink('https://dev.azure.com/org'), /doesn’t include a project/);
  assert.throws(() => parseAdoLink('http://dev.azure.com/org/proj'), /https/);
  assert.deepEqual(splitList(' a, b\n\nc  d,'), ['a', 'b', 'c', 'd']);
});

test('reads repository links and folders, and refuses embedded passwords', () => {
  const remote = (t: string) => { const r = parseRepo(t); assert.equal(r.kind, 'remote'); return r.kind === 'remote' ? [r.host, r.clone, r.web] : []; };
  const gh = ['github', 'https://github.com/a/b.git', 'https://github.com/a/b'];
  assert.deepEqual(remote('https://github.com/a/b/tree/main/tests'), gh);
  assert.deepEqual(remote('a/b'), gh);
  assert.deepEqual(remote('git@github.com:a/b.git'), ['github', 'git@github.com:a/b.git', 'https://github.com/a/b']);
  const ado = 'https://dev.azure.com/org/proj/_git/ui-tests';
  for (const t of [ado, 'https://org@dev.azure.com/org/proj/_git/ui-tests?path=/x', 'git@ssh.dev.azure.com:v3/org/proj/ui-tests']) assert.deepEqual(remote(t), ['ado', ado, ado]);
  for (const t of ['C:\\work\\ui-tests', 'C:/work', './tests', '/srv/tests', '~/tests', '"C:\\my tests"']) assert.equal(parseRepo(t).kind, 'local', t);
  assert.throws(() => parseRepo('https://me:secret@github.com/a/b'), /password or token/);
  assert.throws(() => parseRepo('https://dev.azure.com/org/proj'), /not a repository/);
  assert.match(fileUrl({ web: ado, host: 'ado' }, 'abc', 'tests/a b.ts', 4)!, /path=%2Ftests%2Fa%20b\.ts&version=GCabc&line=4/);
});

test('picks the smallest set of artifacts that should hold a report', () => {
  const pick = (...names: string[]) => { const r = rankArtifacts(names.map(name => ({ name }))); return { likely: r.likely.map(t => t.map(a => a.name)), rest: r.rest.map(a => a.name) }; };
  assert.deepEqual(pick('drop', 'playwright-report', 'blob-report-1', 'blob-report-2', 'coverage-report'), { likely: [['blob-report-1', 'blob-report-2'], ['playwright-report']], rest: ['drop', 'coverage-report'] });
  assert.deepEqual(pick('drop'), { likely: [], rest: ['drop'] });
  assert.deepEqual(latestAttempts(['blob-1', 'blob-2', 'blob-2-attempt2', 'blob-2-attempt-3'].map(name => ({ name }))).map(a => a.name), ['blob-1', 'blob-2-attempt-3']);
});
