// Regenerates samples/ by running the demo suite in sample/ for real.
// Runs from a neutral folder so the reports don't record this machine's paths.
import { spawn } from 'node:child_process';
import { cpSync, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import yazl from 'yazl';

const root = resolve(import.meta.dirname, '..');
const out = join(root, 'samples');
const work = join(process.env.SAMPLE_WORKDIR ?? (process.platform === 'win32' ? 'C:\\Users\\Public' : tmpdir()), 'halcyon-outfitters');

const scenarios = [
  { name: 'Nightly 1041', branch: 'main', faults: '' , format: 'blob' },
  { name: 'Nightly 1042', branch: 'main', faults: 'flaky-search', format: 'blob' },
  { name: 'Nightly 1043', branch: 'main', faults: 'flaky-search,slow-account', format: 'html' },
  { name: 'Nightly 1044', branch: 'main', faults: 'flaky-basket', format: 'blob' },
  { name: 'PR 318: product page', branch: 'feature/product-page', faults: 'basket-label,flaky-search', format: 'blob' },
  { name: 'Nightly 1045', branch: 'main', faults: 'payments,rounding,flaky-search', format: 'artifact' },
];

const lastNight = new Date().setUTCHours(2, 0, 0, 0);

const clean = () => {
  rmSync(work, { recursive: true, force: true });
};
const playwright = (args: string[], env: Record<string, string> = {}) => new Promise<string>((done, fail) => {
  const child = spawn(process.execPath, [join(work, 'node_modules/@playwright/test/cli.js'), ...args], { cwd: work, env: { ...process.env, ...env, PLAYWRIGHT_HTML_OPEN: 'never', CI: '' } });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  child.on('error', fail);
  child.on('close', () => done(log));
});
const walk = (dir: string): string[] => readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
const zip = (files: [string, string][], to: string) => new Promise<void>((done, fail) => {
  const z = new yazl.ZipFile();
  for (const [path, name] of files) z.addFile(path, name.replace(/\\/g, '/'));
  z.end();
  z.outputStream.pipe(createWriteStream(to)).on('close', done).on('error', fail);
});

clean();
cpSync(join(root, 'sample'), work, { recursive: true, filter: p => !p.includes('test-results') });
// Copied rather than linked, because traces record the path of Playwright itself.
for (const name of ['@playwright', 'playwright', 'playwright-core']) cpSync(join(root, 'node_modules', name), join(work, 'node_modules', name), { recursive: true });
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
try {
  const make = async (s: (typeof scenarios)[number], i: number) => {
    const slug = `${i + 1}-${s.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    const blobs = join(work, 'blobs', slug);
    for (const shard of [1, 2]) {
      const log = await playwright(['test', `--shard=${shard}/2`, '--reporter=blob'], {
        FAULTS: s.faults, SHOP_PORT: String(4555 + i), SAMPLE_OUT: join(work, 'out', slug), PLAYWRIGHT_BLOB_OUTPUT_FILE: join(blobs, `report-${shard}.zip`),
      });
      if (!existsSync(join(blobs, `report-${shard}.zip`))) throw new Error(`No report for ${s.name}:\n${log}`);
    }
    let files: string[];
    if (s.format === 'blob') {
      files = [1, 2].map(n => `${slug}-shard-${n}.zip`);
      for (const n of [1, 2]) cpSync(join(blobs, `report-${n}.zip`), join(out, files[n - 1]));
    } else if (s.format === 'artifact') {
      files = [`${slug}-pipeline-artifact.zip`];
      await zip([1, 2].map(n => [join(blobs, `report-${n}.zip`), `playwright-blobs/shard-${n}/report.zip`]), join(out, files[0]));
    } else {
      const html = join(work, 'html');
      await playwright(['merge-reports', '--reporter=html', blobs], { PLAYWRIGHT_HTML_OUTPUT_DIR: html });
      files = [`${slug}-html-report.zip`];
      // The bundled trace viewer is large and the app has its own.
      await zip(walk(html).filter(p => !relative(html, p).startsWith('trace')).map(p => [p, join('playwright-report', relative(html, p))]), join(out, files[0]));
    }
    console.log(`${s.name}: ${files.join(', ')}`);
    // The runs are made at the same time, so date them a day apart to give the history an order.
    return { name: s.name, branch: s.branch, files, startedAt: new Date(lastNight - (scenarios.length - 1 - i) * 86_400_000).toISOString() };
  };
  // Three at a time keeps this quick without slowing the browsers enough to cause real timeouts.
  const manifest: Awaited<ReturnType<typeof make>>[] = [];
  for (let i = 0; i < scenarios.length; i += 3) manifest.push(...await Promise.all(scenarios.slice(i, i + 3).map((s, n) => make(s, i + n))));
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
} finally { clean(); }
