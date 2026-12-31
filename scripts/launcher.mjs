// Starts Proscenium, and swaps in a new version when the app asks for one.
// Each version has its own folder in versions/. Settings and data sit beside this file, so updates never touch them.
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const home = dirname(fileURLToPath(import.meta.url));
const versions = join(home, 'versions');
const failedFile = join(versions, 'failed.json');
const START_LIMIT = 60_000;

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(`Proscenium needs Node 22.18 or later. This is ${process.versions.node}. Get a newer one from https://nodejs.org`);
  process.exit(1);
}

const compare = (a, b) => { const [x, y] = [a, b].map(v => v.split('.').map(Number)); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
/** Newest first. */
const installed = () => readdirSync(versions).filter(v => /^\d+\.\d+\.\d+$/.test(v) && existsSync(join(versions, v, 'server', 'index.ts'))).sort(compare).reverse();
const failed = () => { try { return JSON.parse(readFileSync(failedFile, 'utf8')); } catch { return []; } };
const setFailed = list => writeFileSync(failedFile, JSON.stringify(list));

function start(version, script = 'index.ts', extra = {}) {
  const env = { ...process.env, PROSCENIUM_HOME: home, PROSCENIUM_LAUNCHED: '1', ...extra };
  return spawn(process.execPath, ['--use-system-ca', join(versions, version, 'server', script)], { cwd: home, env, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
}

/** Runs a version until it stops. With `previous`, it's on trial: if it doesn't start, that one comes back. */
function run(version, previous = null, extra = {}) {
  const child = start(version, 'index.ts', extra);
  let next = null, onTrial = previous !== null;
  const timer = onTrial && setTimeout(() => child.kill(), START_LIMIT);
  child.on('message', message => {
    if (message?.type === 'switch') next = message.version;
    if (message?.type !== 'ready' || !onTrial) return;
    onTrial = false;
    clearTimeout(timer);
    tidy(version, previous);
  });
  child.on('exit', code => {
    clearTimeout(timer);
    if (onTrial) {
      console.error(`Version ${version} didn’t start, so going back to ${previous}.`);
      setFailed([...new Set([...failed(), version])]);
      return run(previous, null, { PROSCENIUM_FAILED_UPDATE: version });
    }
    if (next && installed().includes(next)) {
      setFailed(failed().filter(v => v !== next));
      return run(next, version);
    }
    process.exit(code ?? 0);
  });
}

/** Keeps the version before this one, in case it's needed again, and picks up any changes to this file. */
function tidy(version, previous) {
  try {
    for (const old of installed()) if (old !== version && old !== previous) rmSync(join(versions, old), { recursive: true, force: true, maxRetries: 5 });
    const mine = join(home, 'launcher.mjs');
    copyFileSync(join(versions, version, 'launcher.mjs'), `${mine}.new`);
    renameSync(`${mine}.new`, mine);
    copyFileSync(join(versions, version, '.env.example'), join(home, '.env.example'));
  } catch (e) { console.error(`Updated, but couldn’t tidy up: ${e.message}`); }
}

const version = installed().find(v => !failed().includes(v)) ?? installed()[0];
if (!version) {
  console.error('No version of Proscenium was found in the versions folder. Download the zip again.');
  process.exit(1);
}
// Ctrl+C reaches the app as well. Wait for it to close.
process.on('SIGINT', () => {});
if (process.argv[2] === 'doctor') start(version, 'doctor-cli.ts').on('exit', code => process.exit(code ?? 0));
else run(version);
