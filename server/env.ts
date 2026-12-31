import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitList } from './links.ts';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const envFile = resolve(root, '.env');
export const hasEnvFile = existsSync(envFile);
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
  dataDir: resolve(root, text('PROSCENIUM_DATA_DIR') ?? './data'),
  maxUploadBytes: number('PROSCENIUM_MAX_UPLOAD_MB', 2048) * 1024 * 1024,
  ado: {
    links: [
      ...splitList(text('ADO_LINKS')),
      // The first version used these two settings.
      ...(text('ADO_ORG_URL') && text('ADO_PROJECT') ? [`${text('ADO_ORG_URL')!.replace(/\/+$/, '')}/${encodeURIComponent(text('ADO_PROJECT')!)}`] : []),
    ],
    pat: text('ADO_PAT'),
  },
  testRepo: text('TEST_REPO'),
  datadog: {
    site: text('DD_SITE'),
    apiKey: text('DD_API_KEY'),
    appKey: text('DD_APP_KEY'),
    env: text('DD_ENV'),
    services: splitList(text('DD_SERVICES')),
  },
};

export type Config = typeof config;
