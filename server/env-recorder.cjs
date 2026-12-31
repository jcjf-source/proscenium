// Loaded before the user's own Playwright, to see which variables their config reads. It passes on
// names only, never values. Reads made by Playwright itself, or by dotenv filling variables in, don't count.
'use strict';
const { writeSync } = require('node:fs');
const env = process.env, seen = new Set(), LIBRARY = /[\\/]node_modules[\\/]/, IGNORED = /[\\/]node_modules[\\/](?:.*[\\/]node_modules[\\/])?(?:@?playwright(?:-core)?|@?dotenv[\w-]*)[\\/]/;
let copying = null, looks = 0;
function note(name) {
  // Copying every variable, as in { ...process.env }, says nothing about which ones matter.
  if (typeof name !== 'string' || seen.has(name) || name === copying || ++looks > 20_000) return;
  const { stackTraceLimit, prepareStackTrace } = Error;
  let files;
  try { Error.stackTraceLimit = 14; Error.prepareStackTrace = (_, frames) => frames.map(f => f.getFileName() ?? ''); files = new Error().stack; } finally { Error.stackTraceLimit = stackTraceLimit; Error.prepareStackTrace = prepareStackTrace; }
  const from = Array.isArray(files) ? files.filter(f => f && f !== __filename && !f.startsWith('node:')) : [];
  if (!from.length || IGNORED.test(from[0]) || !from.some(f => !LIBRARY.test(f))) return;
  seen.add(name);
  try { writeSync(4, `${name}\n`); } catch { /* nobody is listening */ }
}
process.env = new Proxy(env, {
  get(all, name) { note(name); return all[name]; },
  has(all, name) { note(name); return name in all; },
  set(all, name, value) { all[name] = value; return true; },
  getOwnPropertyDescriptor(all, name) { copying = name; return Reflect.getOwnPropertyDescriptor(all, name); },
});
require('node:module').syncBuiltinESMExports();
