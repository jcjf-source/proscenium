import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import yazl from 'yazl';
import { openDatabase } from '../server/db.ts';
import { Store } from '../server/ingest.ts';

export const samples = join(import.meta.dirname, '..', 'samples');

export async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'proscenium-test-'));
  const db = openDatabase(join(dir, 'data'));
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, db, store: new Store(db, join(dir, 'data')) };
}

export function makeZip(to: string, files: Record<string, string | Buffer | { path: string }>) {
  return new Promise<string>((done, fail) => {
    const z = new yazl.ZipFile();
    for (const [name, value] of Object.entries(files)) {
      if (typeof value === 'object' && 'path' in value) z.addFile(value.path, name);
      else z.addBuffer(Buffer.from(value as string), name);
    }
    z.end();
    z.outputStream.pipe(createWriteStream(to)).on('close', () => done(to)).on('error', fail);
  });
}

export const jsonReport = (overrides: object = {}) => ({
  config: { version: '1.50.0', rootDir: '/ci/tests', metadata: { gitCommit: { hash: 'abc1234', branch: 'main' } } },
  suites: [{
    title: 'a.spec.ts', file: 'a.spec.ts', specs: [], suites: [{
      title: 'Group', specs: [{
        title: 'does a thing', file: 'a.spec.ts', line: 3, tests: [{
          projectName: 'chromium', status: 'unexpected', results: [{
            retry: 0, status: 'failed', duration: 12, startTime: '2026-01-02T03:04:05.000Z', stdout: [{ text: 'password=hunter2\n' }], stderr: [],
            errors: [{ message: 'Error: request failed with Authorization: Bearer abcdefghijklmnop' }],
            attachments: [{ name: 'shot', contentType: 'image/png', path: '/ci/test-results/a-thing/shot.png' }, { name: 'gone', contentType: 'image/png', path: 'C:\\Windows\\win.ini' }],
          }],
        }],
      }],
    }],
  }],
  errors: [], stats: { startTime: '2026-01-02T03:04:05.000Z', duration: 20 }, ...overrides,
});
