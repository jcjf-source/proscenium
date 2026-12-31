import { Connections } from './connections.ts';
import { openDatabase } from './db.ts';
import { config } from './env.ts';
import { Store } from './ingest.ts';
import { runDoctor } from './doctor.ts';

const marks = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL', off: 'OFF ' };
let group = '';
const checks = await runDoctor(config, new Connections(config, new Store(openDatabase(config.dataDir), config.dataDir)));
for (const c of checks) {
  if (c.group !== group) console.log(`\n${(group = c.group)}`);
  console.log(`  ${marks[c.status]}  ${c.label}: ${c.detail}`);
  if (c.fix) console.log(`        ${c.fix}`);
}
console.log();
process.exitCode = checks.some(c => c.status === 'fail') ? 1 : 0;
