import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSystems } from './apis.ts';
import { readEnv } from './envfile.ts';
import { readAlways, readEnvironments, rerunFolder, type RerunConfig } from './reruns.ts';
import { splitList } from './links.ts';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Settings and data live here. The launcher sets it, as each release has its own folder. */
export const home = process.env.PROSCENIUM_HOME ? resolve(process.env.PROSCENIUM_HOME) : root;
export const envFile = resolve(home, '.env');
const outside = { ...process.env };
for (const name of Object.keys(outside)) if (name.startsWith('PROSCENIUM_')) delete outside[name];
/** Settings this computer already had. They win over the file, which is what CI expects. */
const already = new Set(Object.keys(process.env).map(fold));
function fold(name: string) { return process.platform === 'win32' ? name.toUpperCase() : name; }
export const isOutside = (name: string) => already.has(fold(name));
const original = { ...process.env };
let fromFile: string[] = [];

/** Reads .env and works out the settings. Can be called again once the file changes. */
export function loadConfig(): Config {
  let text = '';
  try { text = readFileSync(envFile, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  const values = readEnv(text);
  const config = readConfig(values);
  // Programs that Proscenium starts, such as git, get the file's settings too.
  for (const name of fromFile) delete process.env[name];
  fromFile = Object.keys(values).filter(n => !isOutside(n));
  for (const name of fromFile) process.env[name] = values[name];
  return config;
}

/** Works out the settings from the contents of a .env file. Throws when one makes no sense. */
export function readConfig(file: Record<string, string>) {
  const env: Record<string, string | undefined> = { ...Object.fromEntries(Object.entries(file).filter(([n]) => !isOutside(n))), ...original };
  const text = (name: string) => env[name]?.trim() || null;
  const number = (name: string, fallback: number, most = Infinity) => {
    const raw = text(name);
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || value > most) throw new Error(`${name} in .env must be a positive number${most === Infinity ? '' : ` up to ${most}`}, but it is "${raw}".`);
    return value;
  };
  return {
    port: number('PORT', 4600, 65535),
    dataDir: resolve(home, text('PROSCENIUM_DATA_DIR') ?? './data'),
    maxUploadBytes: number('PROSCENIUM_MAX_UPLOAD_MB', 2048) * 1024 * 1024,
    rulesFile: resolve(home, text('PROSCENIUM_RULES') ?? './my-rules.json') as string | null,
    updates: text('PROSCENIUM_UPDATES')?.toLowerCase() !== 'off',
    ado: {
      links: [
        ...splitList(text('ADO_LINKS')),
        // The first version used these two settings.
        ...(text('ADO_ORG_URL') && text('ADO_PROJECT') ? [`${text('ADO_ORG_URL')!.replace(/\/+$/, '')}/${encodeURIComponent(text('ADO_PROJECT')!)}`] : []),
      ],
      pat: text('ADO_PAT'),
    },
    testRepo: text('TEST_REPO'),
    rerun: { folder: rerunFolder(text('RERUN_FOLDER'), text('TEST_REPO'), home), environments: readEnvironments(env), always: readAlways(env), base: outside } as RerunConfig,
    apis: readSystems(env, home),
    datadog: {
      site: text('DD_SITE'),
      apiKey: text('DD_API_KEY'),
      appKey: text('DD_APP_KEY'),
      env: text('DD_ENV'),
      services: splitList(text('DD_SERVICES')),
    },
  };
}

export type Config = ReturnType<typeof readConfig>;
