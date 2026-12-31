// Makes the zip that a release offers: the app, ready built, with everything it needs but Node.
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { build } from 'vite';
import yazl from 'yazl';

const root = join(import.meta.dirname, '..');
const out = join(root, 'release');
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string };
const changes = (await readFile(join(root, 'CHANGELOG.md'), 'utf8')).split(/^## /m).find(s => s.startsWith(`${version}\n`));
if (!changes) throw new Error(`CHANGELOG.md has no section for ${version}.`);

await rm(out, { recursive: true, force: true });
const top = join(out, 'Proscenium');
const app = join(top, 'versions', version);
await mkdir(app, { recursive: true });
for (const name of ['server', 'shared', 'samples', 'package.json', 'package-lock.json', '.env.example']) await cp(join(root, name), join(app, name), { recursive: true });
await cp(join(root, 'scripts', 'launcher.mjs'), join(app, 'launcher.mjs'));
await build({ root: join(root, 'web'), configFile: join(root, 'vite.config.ts'), logLevel: 'warn', build: { outDir: join(app, 'dist'), emptyOutDir: true } });
execFileSync('npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund', { cwd: app, shell: true, stdio: 'inherit' });
await rm(join(app, 'node_modules', '.bin'), { recursive: true, force: true });
// The interface has these built in, so their licences travel with it.
for (const name of ['react', 'react-dom', 'scheduler', '@fontsource-variable/instrument-sans', '@fontsource-variable/jetbrains-mono']) {
  await cp(join(root, 'node_modules', name, 'LICENSE'), join(app, 'dist', 'licenses', `${name.split('/').pop()}.txt`));
}

await cp(join(root, 'scripts', 'launcher.mjs'), join(top, 'launcher.mjs'));
await cp(join(root, '.env.example'), join(top, '.env.example'));
await cp(join(root, 'README.md'), join(top, 'README.md'));
await writeFile(join(top, 'start.cmd'), ['@echo off', 'title Proscenium', 'cd /d "%~dp0"', 'where node >nul 2>nul', 'if errorlevel 1 (', '  echo Proscenium needs Node 22.18 or later. Get it from https://nodejs.org', '  pause', '  exit /b 1', ')', 'node launcher.mjs', 'if errorlevel 1 pause', ''].join('\r\n'));
await writeFile(join(out, 'notes.md'), changes.slice(version.length).trim() + '\n');

const zip = new yazl.ZipFile();
for (const e of (await readdir(top, { recursive: true, withFileTypes: true })).filter(e => e.isFile())) {
  const path = join(e.parentPath, e.name);
  zip.addFile(path, relative(out, path).split(sep).join('/'));
}
zip.end();
const file = join(out, `proscenium-${version}.zip`);
await new Promise((done, fail) => { zip.outputStream.pipe(createWriteStream(file)).on('close', () => done(null)).on('error', fail); });
console.log(`${relative(root, file)}: ${((await stat(file)).size / 1024 ** 2).toFixed(1)} MB`);
