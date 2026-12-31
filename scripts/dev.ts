// Runs the API and Vite together. Vite proxies API calls to the server.
import { spawn } from 'node:child_process';

const children = [
  spawn(process.execPath, ['--watch', '--use-system-ca', 'server/index.ts'], { stdio: 'inherit' }),
  spawn(process.execPath, ['node_modules/vite/bin/vite.js'], { stdio: 'inherit' }),
];
for (const child of children) child.on('exit', () => { for (const other of children) other.kill(); });
