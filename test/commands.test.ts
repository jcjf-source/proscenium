import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isKnown, readLog, readPipeline, readScript } from '../server/commands.ts';

const brief = (list: ReturnType<typeof readScript>) => list.map(c => [c.set, c.config, c.projects]);

test('reads the ways a script can set variables and run Playwright', () => {
  const read = (s: string, npm = {}) => brief(readScript(s, {}, { REGION: 'uk' }, npm));
  assert.deepEqual(read('npm ci\nENV=test USER_TYPE="fund manager" npx playwright test --project=adviser --project client -c e2e/playwright.config.ts'), [[{ ENV: 'test', USER_TYPE: 'fund manager' }, 'e2e/playwright.config.ts', ['adviser', 'client']]]);
  assert.deepEqual(read('export ENV=test; echo hi && npx playwright test \\\n  --project="$ENV-$REGION" # comment --project=no'), [[{ ENV: 'test' }, null, ['test-uk']]]);
  assert.deepEqual(read('set ENV=uat&& npx playwright test'), [[{ ENV: 'uat' }, null, []]]);
  assert.deepEqual(read("$env:ENV = 'sit'\nyarn playwright test"), [[{ ENV: 'sit' }, null, []]]);
  assert.deepEqual(read('npm run e2e -- --project=a', { e2e: 'cross-env ENV=test npm run pw', pw: 'playwright test --workers 2' }), [[{ ENV: 'test' }, null, ['a']]]);
  assert.deepEqual(read('npm run loop', { loop: 'npm run loop' }), []);
  assert.deepEqual(read('npx playwright install && echo playwright test && npx playwright show-report'), []);
});

test('reads the command from a build log', () => {
  const log = '2026-12-31T09:00:00.1234567Z ##[section]Starting: Run playwright test\n2026-12-31T09:00:01.0000000Z Script contents:\n2026-12-31T09:00:01.0000000Z ENV=test PASSWORD=*** npx playwright test --project=adviser\n2026-12-31T09:00:02.0000000Z > cross-env ENV=uat playwright test\n2026-12-31T09:00:03.0000000Z To open last HTML report run:';
  const found = readLog(log, {});
  assert.deepEqual(brief(found), [[{ ENV: 'test', PASSWORD: '***' }, null, ['adviser']], [{ ENV: 'uat' }, null, []]]);
  assert.deepEqual([isKnown('***'), isKnown('$(secret)'), isKnown('${{ x }}'), isKnown('£5 test')], [false, false, false, true]);
});

test('follows parameters, loops, matrices and templates in a pipeline', () => {
  const files: Record<string, string> = {
    'templates/run.yml': 'parameters:\n- name: environment\n- name: users\n  type: object\n  default: [client]\nsteps:\n- ${{ each user in parameters.users }}:\n  - script: npx playwright test --project=${{ user }}\n    env:\n      ENV: ${{ parameters.environment }}\n      USER_TYPE: ${{ user }}\n      DB_PASSWORD: $(dbPassword)\n',
    'vars/uat.yml': 'variables:\n  region: north\n',
  };
  const file = (path: string, from: string) => { const p = [...from.split('/').slice(0, -1), path].join('/'); return files[p] ? { path: p, text: files[p] } : null; };
  const run = (text: string, parameters = {}) => readPipeline(text, 'azure-pipelines.yml', { parameters, variables: {}, npm: {}, file });

  const templated = 'parameters:\n- name: environment\n  default: test\nvariables:\n- group: secrets\n- template: vars/${{ parameters.environment }}.yml\nstages:\n- stage: E2E\n  jobs:\n  - job: run\n    steps:\n    - checkout: self\n    - template: templates/run.yml\n      parameters:\n        environment: ${{ parameters.environment }}\n        users: [adviser, client]\n';
  const found = run(templated, { environment: 'uat' });
  assert.deepEqual(found.map(c => [c.set.ENV, c.set.USER_TYPE, c.projects, isKnown(c.set.DB_PASSWORD), c.ambient.REGION]), [['uat', 'adviser', ['adviser'], false, 'north'], ['uat', 'client', ['client'], false, 'north']]);
  assert.equal(run(templated)[0].set.ENV, 'test', 'the default');

  const matrix = 'variables:\n  environment: sit\nstrategy:\n  matrix:\n    a: { userType: adviser }\n    b: { userType: client }\nsteps:\n- ${{ if eq(variables.environment, \'prod\') }}:\n  - script: npx playwright test --project=never\n- task: Bash@3\n  inputs:\n    targetType: inline\n    script: ENV=$(environment) npx playwright test\n';
  assert.deepEqual(run(matrix).map(c => [c.set.ENV, c.ambient.USERTYPE]), [['sit', 'adviser'], ['sit', 'client']]);
  assert.deepEqual(run('a: [unclosed'), []);
  assert.deepEqual(run('steps:\n- template: ../../../etc/passwd\n- template: x.yml@other'), []);
});
