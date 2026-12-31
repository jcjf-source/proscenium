import { execFile } from 'node:child_process';
import { access, constants, mkdir } from 'node:fs/promises';
import { hasEnvFile, type Config } from './env.ts';
import { playwrightVersion } from './ingest.ts';
import type { Check } from '../shared/types.ts';

const ADO_RESOURCE = '499b84ac-1321-427f-aa17-267240ca5798';
type Fetcher = typeof fetch;
type Az = (args: string[]) => Promise<{ ok: boolean; missing: boolean; out: string }>;

/** `az` is a .cmd on Windows, which needs a shell. Arguments here are always fixed strings. */
export const runAz: Az = args => new Promise(done => {
  execFile('az', args, { shell: process.platform === 'win32', timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => {
    const missing = !!err && (/not recognized|not found/i.test(stderr) || (err as NodeJS.ErrnoException).code === 'ENOENT');
    done({ ok: !err, missing, out: err ? stderr.trim() : stdout.trim() });
  });
});

const reason = (e: unknown) => {
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  const code = cause?.code ?? (e as Error).name;
  if (/CERT|SELF_SIGNED|UNABLE_TO/.test(code)) return `the TLS certificate wasn’t trusted (${code})`;
  if (/ENOTFOUND|EAI_AGAIN/.test(code)) return 'the address couldn’t be found';
  if (code === 'TimeoutError') return 'it didn’t answer within 15 seconds';
  return cause?.message ?? (e as Error).message;
};
const networkFix = 'Check the address in .env. Behind a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1 in your shell before starting the app.';

export async function runDoctor(config: Config, deps: { fetch?: Fetcher; az?: Az } = {}): Promise<Check[]> {
  const get = deps.fetch ?? fetch;
  const az = deps.az ?? runAz;
  const [app, ado, datadog] = await Promise.all([checkApp(config), checkAdo(config, get, az), checkDatadog(config, get)]);
  return [...app, ...ado, ...datadog];
}

async function checkApp(config: Config): Promise<Check[]> {
  const checks: Check[] = [
    { id: 'env', group: 'This app', label: '.env file', status: hasEnvFile ? 'ok' : 'warn', detail: hasEnvFile ? 'Loaded.' : 'Not found, so defaults are in use.', fix: hasEnvFile ? undefined : 'Copy .env.example to .env and restart the app.' },
    { id: 'playwright', group: 'This app', label: 'Blob report support', status: 'ok', detail: `Reads blob reports made by Playwright ${playwrightVersion} and earlier.` },
  ];
  try {
    await mkdir(config.dataDir, { recursive: true });
    await access(config.dataDir, constants.W_OK);
    checks.push({ id: 'data', group: 'This app', label: 'Data folder', status: 'ok', detail: config.dataDir });
  } catch {
    checks.push({ id: 'data', group: 'This app', label: 'Data folder', status: 'fail', detail: `Can’t write to ${config.dataDir}.`, fix: 'Set PROSCENIUM_DATA_DIR in .env to a folder you can write to.' });
  }
  return checks;
}

async function checkAdo({ ado }: Config, get: Fetcher, az: Az): Promise<Check[]> {
  const group = 'Azure DevOps';
  const checks: Check[] = [];
  let authorization: string | null = null;
  if (!ado.orgUrl) return [{ id: 'ado', group, label: 'Organisation', status: 'off', detail: 'Not set up.', fix: 'Set ADO_ORG_URL and ADO_PROJECT in .env.' }];
  if (!/^https:\/\//.test(ado.orgUrl)) return [{ id: 'ado', group, label: 'Organisation', status: 'fail', detail: 'ADO_ORG_URL must start with https://', fix: 'For example, https://dev.azure.com/my-org' }];

  if (ado.pat) {
    authorization = `Basic ${Buffer.from(`:${ado.pat}`).toString('base64')}`;
    checks.push({ id: 'ado-auth', group, label: 'Sign-in', status: 'ok', detail: 'Using ADO_PAT from .env.' });
  } else {
    const token = await az(['account', 'get-access-token', '--resource', ADO_RESOURCE, '--query', 'accessToken', '-o', 'tsv']);
    if (token.ok && token.out) {
      authorization = `Bearer ${token.out}`;
      checks.push({ id: 'ado-auth', group, label: 'Sign-in', status: 'ok', detail: 'Using your az login session.' });
    } else if (token.missing) {
      checks.push({ id: 'ado-auth', group, label: 'Sign-in', status: 'fail', detail: 'The Azure CLI isn’t installed.', fix: 'Install it and run az login, or set ADO_PAT in .env.' });
    } else {
      checks.push({ id: 'ado-auth', group, label: 'Sign-in', status: 'fail', detail: 'The Azure CLI couldn’t get a token.', fix: 'Run az login, then check again.' });
    }
  }
  if (!authorization) return checks;

  const path = ado.project ? `/_apis/projects/${encodeURIComponent(ado.project)}?api-version=7.1` : '/_apis/projects?$top=1&api-version=7.1';
  const label = ado.project ? `Project ${ado.project}` : 'Organisation';
  try {
    // A rejected sign-in redirects to a login page instead of returning 401.
    const res = await get(ado.orgUrl + path, { headers: { authorization, accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    if (res.status === 200 && res.headers.get('content-type')?.includes('json')) checks.push({ id: 'ado-project', group, label, status: ado.project ? 'ok' : 'warn', detail: 'Reachable.', fix: ado.project ? undefined : 'Set ADO_PROJECT in .env.' });
    else if (res.status === 404) checks.push({ id: 'ado-project', group, label, status: 'fail', detail: 'Not found, or you don’t have access to it.', fix: 'Check ADO_ORG_URL and ADO_PROJECT in .env.' });
    else checks.push({ id: 'ado-project', group, label, status: 'fail', detail: `The sign-in was refused (HTTP ${res.status}).`, fix: 'Check that this account or token can read the project.' });
  } catch (e) {
    checks.push({ id: 'ado-project', group, label, status: 'fail', detail: `Couldn’t connect: ${reason(e)}.`, fix: networkFix });
  }
  return checks;
}

async function checkDatadog({ datadog: dd }: Config, get: Fetcher): Promise<Check[]> {
  const group = 'Datadog';
  if (!dd.site && !dd.apiKey && !dd.appKey) return [{ id: 'dd', group, label: 'Account', status: 'off', detail: 'Not set up.', fix: 'Set DD_SITE, DD_API_KEY and DD_APP_KEY in .env.' }];
  const missing = Object.entries({ DD_SITE: dd.site, DD_API_KEY: dd.apiKey, DD_APP_KEY: dd.appKey }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return [{ id: 'dd', group, label: 'Account', status: 'fail', detail: `Missing ${missing.join(' and ')}.`, fix: 'Add the missing values to .env.' }];
  if (!/^[a-z0-9.-]+$/i.test(dd.site!)) return [{ id: 'dd', group, label: 'Account', status: 'fail', detail: 'DD_SITE should be a site name, not a URL.', fix: 'For example, datadoghq.eu' }];

  const base = `https://api.${dd.site}`;
  const keys = { 'DD-API-KEY': dd.apiKey!, 'DD-APPLICATION-KEY': dd.appKey!, 'content-type': 'application/json' };
  const checks: Check[] = [];
  try {
    const res = await get(`${base}/api/v1/validate`, { headers: { 'DD-API-KEY': dd.apiKey! }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return [{ id: 'dd-key', group, label: 'API key', status: 'fail', detail: `Refused by ${dd.site} (HTTP ${res.status}).`, fix: 'Check DD_API_KEY, and that DD_SITE matches the address you use for Datadog.' }];
    checks.push({ id: 'dd-key', group, label: 'API key', status: 'ok', detail: `Accepted by ${dd.site}.` });

    const services = dd.services.length ? `service:(${dd.services.map(s => `"${s.replace(/["\\]/g, '')}"`).join(' OR ')})` : '';
    const query = [services, dd.env && `env:${dd.env}`].filter(Boolean).join(' ') || '*';
    const spans = await get(`${base}/api/v2/spans/events/search`, {
      method: 'POST', headers: keys, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ data: { type: 'search_request', attributes: { filter: { query, from: 'now-1d', to: 'now' }, page: { limit: 1 }, sort: '-timestamp' } } }),
    });
    if (spans.status === 401 || spans.status === 403) checks.push({ id: 'dd-traces', group, label: 'Traces', status: 'fail', detail: 'The application key can’t read traces.', fix: 'Give the key the apm_read scope.' });
    else if (!spans.ok) checks.push({ id: 'dd-traces', group, label: 'Traces', status: 'fail', detail: `The trace search failed (HTTP ${spans.status}).`, fix: 'Check DD_ENV and DD_SERVICES in .env.' });
    else {
      const found = ((await spans.json()) as { data?: unknown[] }).data?.length ?? 0;
      checks.push(found
        ? { id: 'dd-traces', group, label: 'Traces', status: 'ok', detail: `Found traces from the last day for ${query}.` }
        : { id: 'dd-traces', group, label: 'Traces', status: 'warn', detail: `No traces in the last day for ${query}.`, fix: 'Check DD_ENV and DD_SERVICES. Without traces, failures can only be matched to logs.' });
    }
  } catch (e) {
    checks.push({ id: 'dd-network', group, label: 'Connection', status: 'fail', detail: `Couldn’t connect: ${reason(e)}.`, fix: networkFix });
  }
  return checks;
}
