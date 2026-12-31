import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSystems } from './apis.ts';
import { readAlways, readEnvironments, rerunFolder, type RerunConfig } from './reruns.ts';
import { splitList } from './links.ts';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Settings and data live here. The launcher sets it, as each release has its own folder. */
export const home = process.env.PROSCENIUM_HOME ? resolve(process.env.PROSCENIUM_HOME) : root;
export const envFile = resolve(home, '.env');
export const hasEnvFile = existsSync(envFile);
const outside = { ...process.env };
for (const name of Object.keys(outside)) if (name.startsWith('PROSCENIUM_')) delete outside[name];
// Real environment variables win over the file, which is what CI expects.
if (hasEnvFile) process.loadEnvFile(envFile);

const text = (name: string) => process.env[name]?.trim() || null;
const number = (name: string, fallback: number) => {
  const raw = text(name);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} in .env must be a positive number, but it is "${raw}".`);
  return value;
};

export const config = {
  port: number('PORT', 4600),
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
  rerun: { folder: rerunFolder(text('RERUN_FOLDER'), text('TEST_REPO'), home), environments: readEnvironments(process.env), always: readAlways(process.env), base: outside } as RerunConfig,
  apis: readSystems(process.env, home),
  datadog: {
    site: text('DD_SITE'),
    apiKey: text('DD_API_KEY'),
    appKey: text('DD_APP_KEY'),
    env: text('DD_ENV'),
    services: splitList(text('DD_SERVICES')),
  },
};

export type Config = typeof config;
