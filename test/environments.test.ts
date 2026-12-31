import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AdoClient } from '../server/ado.ts';
import type { TestCommand } from '../server/commands.ts';
import { chooseWays, environmentNames, named, type BuildRun } from '../server/environments.ts';
import { parseAdoLink } from '../server/links.ts';
import { checkReruns, readAlways, Reruns } from '../server/reruns.ts';
import type { RerunView } from '../shared/types.ts';
import { setup } from './helpers.ts';

const modules = resolve(dirname(fileURLToPath(import.meta.url)), '../node_modules');
const command = (set: Record<string, string>, more: Partial<TestCommand> = {}): TestCommand => ({ set, ambient: {}, config: null, projects: [], ...more });

test('recognises environments by whole words only', () => {
  assert.deepEqual(named('client.uat-2.example.com', ['uat', 'uat-2', 'test']), ['uat-2']);
  assert.deepEqual(named('latest.example.com', ['test']), []);
  assert.deepEqual(named('SIT_adviser', ['sit']), ['sit']);
});

test('chooses the environment and type of user a test failed with', () => {
  const base = { names: ['test', 'uat'], reads: ['ENV', 'USER_TYPE'], hosts: ['uat.app.example.com'], project: '', source: 'pipeline' as const };
  const commands = ['adviser', 'client'].flatMap(u => ['test', 'uat'].map(e => command({ ENV: e, USER_TYPE: u, NODE_OPTIONS: '--require x', DB_PASSWORD: '$(db)' }, { projects: [u] })));
  const found = chooseWays({ ...base, commands, project: 'client' });
  assert.equal(found.failedIn, 'uat');
  assert.deepEqual(found.ways.map(w => [w.environment, w.set, w.missing, w.variant]), [['test', { ENV: 'test', USER_TYPE: 'client' }, ['DB_PASSWORD'], null], ['uat', { ENV: 'uat', USER_TYPE: 'client' }, ['DB_PASSWORD'], null]]);

  const unclear = chooseWays({ ...base, commands: commands.map(c => ({ ...c, projects: [] })) });
  assert.deepEqual(unclear.ways.filter(w => w.environment === 'uat').map(w => w.variant), ['USER_TYPE=adviser', 'USER_TYPE=client'], 'asks which');

  const onlyConfig = chooseWays({ ...base, commands: [] });
  assert.deepEqual([onlyConfig.failedIn, onlyConfig.ways[1].set], ['uat', { ENV: 'uat' }]);
  const upper = chooseWays({ ...base, commands: [command({ ENV: 'TEST', NODE_ENV: 'test' })] });
  assert.deepEqual(upper.ways.map(w => w.set), [{ ENV: 'TEST', NODE_ENV: 'test' }, { ENV: 'UAT', NODE_ENV: 'test' }]);
  assert.equal(chooseWays({ ...base, reads: ['SOMETHING'], commands: [] }).chooses, false);
  const ambient = chooseWays({ ...base, commands: [command({}, { ambient: { ENV: 'uat', UNRELATED: 'x' } })] });
  assert.deepEqual(ambient.ways[1].set, { ENV: 'uat' });
});

test('reads how a build ran, and only from Azure DevOps', async () => {
  const asked: string[] = [];
  const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
  const get = (async (input: string) => {
    const u = new URL(input), path = u.pathname.split('/_apis/')[1];
    asked.push(path);
    if (path === 'build/builds/9') return json({ id: 9, buildNumber: '1', definition: { id: 4 }, parameters: '{"userType":"adviser"}', templateParameters: { environment: 'uat' } });
    if (path === 'build/definitions/4') return json({ process: { yamlFilename: '/pipelines/e2e.yml' }, variables: { region: { value: 'uk' }, dbPassword: { value: null, isSecret: true } } });
    if (path.endsWith('/timeline')) return json({ records: [{ type: 'Job', name: 'Tests', log: { id: 2 } }, { type: 'Task', name: 'Run Playwright', log: { id: 7 } }, { type: 'Task', name: 'Skipped', log: null }] });
    if (path.endsWith('/logs/1')) return new Response('steps:\n- script: npx playwright test\n', { headers: { 'content-type': 'text/plain' } });
    if (path.endsWith('/logs/7')) return json({ count: 1, value: ['2026-12-31T09:00:00.0Z ENV=uat npx playwright test'] });
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  const ran = await new AdoClient('PAT', [], { fetch: get }).howItRan(parseAdoLink('https://dev.azure.com/o/p/_build/results?buildId=9'), 9);
  assert.deepEqual(ran, { yamlPath: '/pipelines/e2e.yml', parameters: { environment: 'uat' }, variables: { region: 'uk', userType: 'adviser' }, expanded: 'steps:\n- script: npx playwright test\n', logs: ['2026-12-31T09:00:00.0Z ENV=uat npx playwright test'] });
  assert.ok(!asked.some(p => p.endsWith('/logs/2')));
});

/** Tests like a real team's: a config made from the environment and type of user, a file of logins for each, and a pipeline that picks them. */
async function project(t: TestContext, build: BuildRun | null = null) {
  const { db, dir, store } = await setup(t);
  const server = createServer((req, res) => res.writeHead(200).end(req.headers.host));
  // Stands in for every address, as a proxy, because made-up ones can't be looked up.
  server.on('connect', (_, socket) => { socket.write('HTTP/1.1 200 OK\r\n\r\n'); server.emit('connection', socket); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const root = join(dir, 'repo'), files: Record<string, string> = {
    'package.json': JSON.stringify({ type: 'module', scripts: { e2e: 'playwright test' } }),
    '.env.test': 'DB_PASSWORD=test-db-password\n', '.env.uat': 'DB_PASSWORD=uat-db-password\n', '.env.prod': 'DB_PASSWORD=prod-db-password\n', '.env.example': 'DB_PASSWORD=\n',
    'configuration/users.ts': "export const users = { adviser: 'ann', client: 'carl' } as Record<string, string>;\n",
    'configuration/environment.ts': `import { parseEnv } from 'node:util';\nimport { readFileSync } from 'node:fs';\nimport { join } from 'node:path';\nexport const environment = process.env.ENV ?? 'none';\nexport const settings = parseEnv(readFileSync(join(import.meta.dirname, '..', '.env.' + environment), 'utf8'));\nexport const url = 'http://' + environment + '.app.example.test';\n`,
    'playwright.config.ts': "import { defineConfig } from '@playwright/test';\nimport { environment, url } from './configuration/environment.ts';\nimport { users } from './configuration/users.ts';\nconst user = process.env.USER_TYPE ?? '';\nif (!users[user]) throw new Error('No such user type: ' + user);\nexport default defineConfig({ testDir: 'tests', projects: [{ name: environment + '-' + user, use: { baseURL: url, proxy: { server: process.env.TEST_PROXY! } } }] });\n",
    'tests/pay.spec.ts': "import { expect, test } from '@playwright/test';\nimport { settings } from '../configuration/environment.ts';\ntest('pays', async ({ request }, info) => { const host = await (await request.get('/')).text(); console.log(settings.DB_PASSWORD); throw new Error([info.project.name, process.env.USER_TYPE, settings.DB_PASSWORD, host].join(' ')); });\n",
    'pipelines/e2e.yml': 'parameters:\n- name: environment\n  default: test\ntrigger: none\nstages:\n- ${{ each user in split }}:\n  - stage: no\n- stage: tests\n  jobs:\n  - job: e2e\n    strategy:\n      matrix:\n        adviser: { userType: adviser }\n        client: { userType: client }\n    steps:\n    - template: steps.yml\n      parameters: { environment: "${{ parameters.environment }}" }\n',
    'pipelines/steps.yml': 'parameters:\n- name: environment\nsteps:\n- script: npm run e2e -- --project=${{ parameters.environment }}-$(userType)\n  env:\n    ENV: ${{ parameters.environment }}\n    USER_TYPE: $(userType)\n',
  };
  for (const [name, text] of Object.entries(files)) { await mkdir(dirname(join(root, name)), { recursive: true }); await writeFile(join(root, name), text); }
  await symlink(modules, join(root, 'node_modules'), 'junction');
  const report = join(dir, 'report.json');
  await writeFile(report, JSON.stringify({
    config: { version: '1.50.0' }, stats: { startTime: '2026-12-01T09:00:00Z', duration: 5 }, errors: [],
    suites: [{ title: 'pay.spec.ts', file: 'pay.spec.ts', specs: [{ title: 'pays', file: 'pay.spec.ts', line: 3, tests: [{ projectName: 'uat-client', status: 'unexpected', results: [{ retry: 0, status: 'failed', duration: 5, startTime: '2026-12-01T09:00:00Z', attachments: [], errors: [{ message: `Error: apiRequestContext.get: 503 http://uat.app.example.test/` }] }] }] }] }],
  }));
  const { id: run } = await store.import([{ path: report, name: 'report.json' }], dir);
  const { id } = db.prepare('SELECT id FROM tests WHERE run_id = ?').get(run) as { id: number };
  const { SystemRoot, PATH, Path, TEMP, TMP, USERPROFILE, HOME } = process.env;
  const config = { folder: root, environments: [], always: { TEST_PROXY: `http://127.0.0.1:${port}` }, base: { SystemRoot, PATH: PATH ?? Path, TEMP, TMP, USERPROFILE, HOME } };
  const reruns = new Reruns(store, config);
  reruns.builds = () => Promise.resolve(build);
  t.after(() => reruns.close());
  const view = async () => (await reruns.view(id)) as Extract<RerunView, { status: 'ok' }>;
  const finish = async () => { for (;;) { const v = await view(); if (!v.running) return v; await sleep(100); } };
  return { db, reruns, id, view, finish, config, root };
}

test('works out where to rerun from the pipeline, and only goes where it’s allowed', { timeout: 60_000 }, async t => {
  const p = await project(t);
  assert.deepEqual(await environmentNames(p.root), ['prod', 'test', 'uat']);
  const first = await p.view();
  assert.equal(first.setup, null);
  assert.deepEqual([first.environments, first.chosen, first.found!.failedIn, first.found!.source], [[], null, 'uat', 'pipeline']);
  assert.deepEqual(first.found!.environments, [{ name: 'prod', allowed: false, live: true }, { name: 'test', allowed: false, live: false }, { name: 'uat', allowed: false, live: false }]);

  p.reruns.allow(['uat', 'test'], ['prod', 'test', 'uat']);
  const ready = await p.view();
  assert.deepEqual(ready.environments.map(e => [e.name, e.variant, e.uses, e.missing]), [['test', null, [{ name: 'ENV', value: 'test' }, { name: 'USER_TYPE', value: 'client' }], []], ['uat', null, [{ name: 'ENV', value: 'uat' }, { name: 'USER_TYPE', value: 'client' }], []]]);
  assert.equal(ready.chosen, ready.environments[1].id);

  await p.reruns.start(p.id, ready.chosen!, false);
  const there = await p.finish();
  assert.equal(there.problem, null);
  const message = (id: number) => (p.db.prepare('SELECT message FROM tests WHERE id = ?').get(id) as { message: string }).message;
  assert.match(message(there.results[0].testId!), /uat-client client \[hidden\] uat\.app\.example\.test/);
  assert.deepEqual(there.results[0].warnings, []);

  await p.reruns.start(p.id, ready.environments[0].id, false);
  const [elsewhere] = (await p.finish()).results;
  assert.match(message(elsewhere.testId!), /test-client client \[hidden\] test\.app\.example\.test/, 'the project is renamed to match');
  assert.doesNotMatch(JSON.stringify(p.db.prepare('SELECT errors FROM attempts').all()), /db-password/);

  p.reruns.allow([], ['uat']);
  assert.deepEqual(p.reruns.allowed(), ['test'], 'others are left alone');
  await assert.rejects(p.reruns.start(p.id, ready.chosen!, false), /Choose an environment/);
  assert.throws(() => p.reruns.allow(['a b']), /isn’t a list/);
  assert.equal((await checkReruns(p.config, ['test']))[0].status, 'ok');
  assert.match((await checkReruns(p.config))[0].detail, /Found prod, test, uat, but/);
});

test('prefers what the build itself says', async t => {
  const p = await project(t, { yamlPath: 'pipelines/e2e.yml', parameters: { environment: 'uat' }, variables: {}, expanded: null, logs: ['2026-12-31T09:00:00.0Z > playwright test --project=uat-client'] });
  p.reruns.allow(['uat']);
  const v = await p.view();
  assert.deepEqual([v.found!.source, v.environments.length, v.environments[0].uses], ['build', 1, [{ name: 'ENV', value: 'uat' }, { name: 'USER_TYPE', value: 'client' }]]);
  assert.deepEqual(readAlways({ RERUN_SET_REGION: 'uk', RERUN_1_SET_X: 'no', RERUN_SET_EMPTY: '' }), { REGION: 'uk' });
});
