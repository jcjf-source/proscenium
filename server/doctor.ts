import { existsSync } from 'node:fs';
import { access, constants, mkdir } from 'node:fs/promises';
import { inspect } from './apis.ts';
import { AdoError, networkReason, type Fetcher } from './ado.ts';
import type { Connections, Deps } from './connections.ts';
import { envFile, type Config } from './env.ts';
import { playwrightVersion } from './ingest.ts';
import { allowedEnvironments, checkReruns, toldEnvironments } from './reruns.ts';
import type { Rules } from './rules.ts';
import type { Check } from '../shared/types.ts';

const networkFix = 'Check the address in Settings. Behind a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1 in your shell before starting the app.';

export async function runDoctor(config: Config, connections: Connections, rules: Rules, deps: Deps = {}): Promise<Check[]> {
  const [app, ado, repo, datadog, reruns] = await Promise.all([checkApp(config), checkAdo(connections), checkRepo(connections), checkDatadog(config, deps.fetch ?? fetch), checkReruns(config.rerun, allowedEnvironments(connections.store.db), toldEnvironments(connections.store.db))]);
  return [...app, ...checkRules(rules), ...ado, ...repo, ...reruns, ...datadog, ...config.apis.map(inspect)];
}

async function checkApp(config: Config): Promise<Check[]> {
  const checks: Check[] = [
    { id: 'env', group: 'This app', label: '.env file', status: existsSync(envFile) ? 'ok' : 'warn', detail: existsSync(envFile) ? 'Loaded.' : 'Not found, so defaults are in use.', fix: existsSync(envFile) ? undefined : 'Choose Edit settings, and Proscenium makes the file for you.' },
    { id: 'playwright', group: 'This app', label: 'Blob report support', status: 'ok', detail: `Reads blob reports made by Playwright ${playwrightVersion} and earlier.` },
  ];
  try {
    await mkdir(config.dataDir, { recursive: true });
    await access(config.dataDir, constants.W_OK);
    checks.push({ id: 'data', group: 'This app', label: 'Data folder', status: 'ok', detail: config.dataDir });
  } catch {
    checks.push({ id: 'data', group: 'This app', label: 'Data folder', status: 'fail', detail: `Can’t write to ${config.dataDir}.`, fix: 'Choose a data folder you can write to in Settings.' });
  }
  return checks;
}

function checkRules(rules: Rules): Check[] {
  const { path, exists, count, problems } = rules.book().view.own;
  const base = { id: 'rules', group: 'This app', label: 'Your own rules' };
  if (problems.length) return [{ ...base, status: 'warn', detail: problems.join(' '), fix: `Correct ${path}. The rest of the file is still used.` }];
  return exists ? [{ ...base, status: 'ok', detail: `${count} ${count === 1 ? 'rule' : 'rules'} from ${path}` }] : [];
}

async function checkAdo(connections: Connections): Promise<Check[]> {
  const group = 'Azure DevOps';
  const sources = connections.sources();
  if (!sources.length) return [{ id: 'ado', group, label: 'Links', status: 'off', detail: 'Not set up.', fix: 'Add links on the Pipelines page, or in Settings.' }];
  try { await connections.ado.authorization(); } catch (e) {
    return [{ id: 'ado-auth', group, label: 'Sign-in', status: 'fail', detail: (e as AdoError).message, fix: (e as AdoError).fix }];
  }
  return Promise.all(sources.map(async (s): Promise<Check> => {
    const base = { id: `ado-${s.id}`, group, label: s.name };
    if (s.error) return { ...base, label: 'Link', status: 'fail', detail: s.error, fix: 'Copy the link again from Azure DevOps.' };
    try { return { ...base, status: 'ok', detail: `${await connections.ado.describe(connections.link(s.id))} can be read.` }; } catch (e) {
      if (!(e instanceof AdoError)) throw e;
      return { ...base, status: 'fail', detail: e.message, fix: e.fix };
    }
  }));
}

async function checkRepo({ repo }: Connections): Promise<Check[]> {
  const base = { id: 'repo', group: 'Test repository', label: 'Repository' };
  if (!repo) return [{ ...base, status: 'off', detail: 'Not set up.', fix: 'Add a link or a folder in Settings.' }];
  if ('problem' in repo) return [{ ...base, status: 'fail', detail: repo.problem, fix: 'Check the test repository in Settings.' }];
  try { return [{ ...base, status: 'ok', detail: await repo.ok.check() }]; } catch (e) { return [{ ...base, status: 'fail', detail: (e as Error).message, fix: 'Check the test repository in Settings.' }]; }
}

async function checkDatadog({ datadog: dd }: Config, get: Fetcher): Promise<Check[]> {
  const group = 'Datadog';
  if (!dd.site && !dd.apiKey && !dd.appKey) return [{ id: 'dd', group, label: 'Account', status: 'off', detail: 'Not set up.', fix: 'Add your site and keys in Settings.' }];
  const missing = Object.entries({ DD_SITE: dd.site, DD_API_KEY: dd.apiKey, DD_APP_KEY: dd.appKey }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return [{ id: 'dd', group, label: 'Account', status: 'fail', detail: `Missing ${missing.join(' and ')}.`, fix: 'Add what’s missing in Settings.' }];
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
    else if (!spans.ok) checks.push({ id: 'dd-traces', group, label: 'Traces', status: 'fail', detail: `The trace search failed (HTTP ${spans.status}).`, fix: 'Check the Datadog environment and services in Settings.' });
    else {
      const found = ((await spans.json()) as { data?: unknown[] }).data?.length ?? 0;
      checks.push(found
        ? { id: 'dd-traces', group, label: 'Traces', status: 'ok', detail: `Found traces from the last day for ${query}.` }
        : { id: 'dd-traces', group, label: 'Traces', status: 'warn', detail: `No traces in the last day for ${query}.`, fix: 'Check DD_ENV and DD_SERVICES. Without traces, failures can only be matched to logs.' });
    }
    const now = Math.floor(Date.now() / 1000);
    const cron = await get(`${base}/api/v1/query?${new URLSearchParams({ from: String(now - 3600), to: String(now), query: 'max:kubernetes_state.cronjob.duration_since_last_schedule{*}' })}`, { headers: keys, signal: AbortSignal.timeout(15_000) });
    if (cron.status === 401 || cron.status === 403) checks.push({ id: 'dd-cron', group, label: 'Kubernetes cron jobs', status: 'fail', detail: 'The application key can’t read metrics.', fix: 'Give the key the timeseries_query permission.' });
    else if (!cron.ok) checks.push({ id: 'dd-cron', group, label: 'Kubernetes cron jobs', status: 'fail', detail: `The metric query failed (HTTP ${cron.status}).` });
    else checks.push(((await cron.json()) as { series?: unknown[] }).series?.length
      ? { id: 'dd-cron', group, label: 'Kubernetes cron jobs', status: 'ok', detail: 'Cron job metrics are coming in.' }
      : { id: 'dd-cron', group, label: 'Kubernetes cron jobs', status: 'warn', detail: 'No cron job metrics in the last hour.', fix: 'Turn on kubernetes_state_core in the Datadog agent, or build dashboards from monitors or logs.' });
  } catch (e) {
    checks.push({ id: 'dd-network', group, label: 'Connection', status: 'fail', detail: `Couldn’t connect: ${networkReason(e)}.`, fix: networkFix });
  }
  return checks;
}
