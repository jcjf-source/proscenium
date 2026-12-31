import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { editEnv, readEnv } from './envfile.ts';
import { hides } from './environments.ts';
import { isCloudAdo, parseAdoLink, splitList } from './links.ts';
import type { SettingsView } from '../shared/types.ts';

export class SettingsError extends Error {}
/** A change that would send a saved login somewhere new, which someone has to agree to. */
export class TrustError extends Error {
  readonly hosts: string[];
  constructor(hosts: string[]) { super(`This would send a saved login to ${hosts.join(' and ')}.`); this.hosts = hosts; }
}

interface Options {
  path: string;
  /** What a new file starts as. */
  example: string;
  /** Whether this computer sets it itself, which wins over the file. */
  outside: (name: string) => boolean;
  /** Throws when the app couldn't start with these settings. */
  check: (values: Record<string, string>) => void;
  /** Starts using the file. Says whether something in it has to wait for a restart. */
  apply: () => boolean;
  /** What has to finish first, if anything. */
  busy: () => string | null;
}

/** The only settings the page can change. Anything else in the file is left alone. */
const KNOWN = /^(?:PORT|PROSCENIUM_(?:DATA_DIR|MAX_UPLOAD_MB|UPDATES|RULES)|ADO_(?:LINKS|PAT|ORG_URL|PROJECT)|TEST_REPO|RERUN_FOLDER|RERUN_SET_\w{1,80}|RERUN_\d{1,2}_(?:NAME|URL|SET_\w{1,80})|API_\d{1,2}_(?:NAME|URL|CERT|KEY|CERT_PASSWORD|USERNAME|PASSWORD)|DD_(?:SITE|API_KEY|APP_KEY|ENV|SERVICES))$/;
const PRIVATE = /^(?:ADO_PAT|DD_API_KEY|DD_APP_KEY|API_\d+_(?:CERT_PASSWORD|USERNAME|PASSWORD))$/;

/** Settings that are never sent to the page. Any address with a login inside it counts too. */
export function isPrivate(name: string, value: string): boolean {
  const own = name.match(/^RERUN_(?:\d+_)?SET_(\w+)$/)?.[1];
  return PRIVATE.test(name) || (!!own && (hides(own) || /user_?name|login|^user$/i.test(own))) || /\/\/[^/\s@]+@|(?:password|pwd|secret|accountkey|token)\s*=/i.test(value);
}

const fingerprint = (text: string | null) => (text === null ? 'none' : createHash('sha256').update(text).digest('hex').slice(0, 16));

export class Settings {
  private readonly o: Options;
  /** The version of the file the app is running with. */
  private using: string | null = null;
  private waiting: string | null = null;
  private restart = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private turn: Promise<unknown> = Promise.resolve();
  constructor(options: Options) { this.o = options; }

  private text() { return readFile(this.o.path, 'utf8').catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw new SettingsError(`The .env file can’t be read (${e.code}).`); }); }

  /** Notes which version of the file is in use. Called once the app has started with it. */
  async started() { this.using = fingerprint(await this.text()); }

  async view(): Promise<SettingsView> {
    const text = await this.text();
    const values = text === null ? {} : readEnv(text);
    const names = Object.keys(values).filter(n => KNOWN.test(n));
    const version = fingerprint(text);
    return {
      path: this.o.path, exists: text !== null, version, changed: this.using !== null && version !== this.using && !this.waiting, waiting: this.waiting, restart: this.restart,
      values: Object.fromEntries(names.filter(n => values[n].trim()).map(n => [n, isPrivate(n, values[n]) ? null : values[n]])),
      outside: [...new Set([...names, 'PORT', 'PROSCENIUM_DATA_DIR', 'PROSCENIUM_MAX_UPLOAD_MB', 'PROSCENIUM_UPDATES', 'PROSCENIUM_RULES', 'ADO_LINKS', 'ADO_PAT', 'TEST_REPO', 'RERUN_FOLDER', 'DD_SITE', 'DD_API_KEY', 'DD_APP_KEY', 'DD_ENV', 'DD_SERVICES'])].filter(this.o.outside),
      others: Object.keys(values).filter(n => !KNOWN.test(n)),
    };
  }

  /** Saves some changes, and starts using them. One at a time. */
  save(input: { version?: unknown; changes?: unknown; trust?: unknown }): Promise<SettingsView> {
    const work = this.turn.then(() => this.write(input));
    this.turn = work.catch(() => {});
    return work;
  }

  private async write({ version, changes, trust }: { version?: unknown; changes?: unknown; trust?: unknown }): Promise<SettingsView> {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new SettingsError('Those aren’t settings.');
    const list = Object.entries(changes as Record<string, unknown>);
    for (const [name, value] of list) {
      if (!KNOWN.test(name)) throw new SettingsError(`${name.slice(0, 60)} can’t be changed here. Edit the .env file itself.`);
      if (value !== null && (typeof value !== 'string' || value.length > 20_000 || value.includes('\0'))) throw new SettingsError(`${name} isn’t something a setting can hold.`);
    }
    const old = await this.text();
    if (version !== fingerprint(old)) throw new SettingsError('The .env file was changed somewhere else while you were editing. Reload this page, then make your changes again.');
    const start = old ?? await readFile(this.o.example, 'utf8').catch(() => '');
    let next: string;
    try { next = editEnv(start, changes as Record<string, string | null>); } catch (e) { throw new SettingsError((e as Error).message); }
    const after = readEnv(next);
    const hosts = newlyTrusted(old === null ? {} : readEnv(old), after, new Set(list.map(([n]) => n))).filter(h => !Array.isArray(trust) || !trust.includes(h));
    if (hosts.length) throw new TrustError(hosts);
    try { this.o.check(after); } catch (e) { throw new SettingsError((e as Error).message); }

    // Written beside it and moved into place, so a crash can't leave half a file.
    const path = existsSync(this.o.path) ? realpathSync(this.o.path) : this.o.path;
    const temp = `${path}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(temp, next, { mode: 0o600, flag: 'wx' });
      if (old !== null && process.platform !== 'win32') await chmod(temp, (await stat(path)).mode & 0o777);
      await rename(temp, path);
    } catch (e) {
      await rm(temp, { force: true });
      throw new SettingsError(`The .env file couldn’t be saved (${(e as NodeJS.ErrnoException).code}). Close it if it’s open in another app, and check you’re allowed to change it.`);
    }
    return this.use();
  }

  /** Starts using the file as it is now, or as soon as nothing would be interrupted. */
  async use(): Promise<SettingsView> {
    const text = await this.text();
    try { this.o.check(text === null ? {} : readEnv(text)); } catch (e) { throw new SettingsError((e as Error).message); }
    this.waiting = this.o.busy();
    if (!this.waiting) this.apply(text);
    else this.timer ??= setInterval(() => {
      this.waiting = this.o.busy();
      if (this.waiting) return;
      this.text().then(t => this.apply(t)).catch(console.error);
      this.stop();
    }, 1000).unref();
    return this.view();
  }
  private apply(text: string | null) { this.restart = this.o.apply(); this.using = fingerprint(text); }
  private stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

/** Addresses that would start to receive a login that's already saved, or the Azure sign-in on this computer. */
function newlyTrusted(before: Record<string, string>, after: Record<string, string>, changed: Set<string>): string[] {
  const found: string[] = [];
  const servers = (v: Record<string, string>) => splitList([v.ADO_LINKS, v.ADO_ORG_URL].filter(Boolean).join(' ')).flatMap(l => { try { return [new URL(/^https?:/i.test(l) ? parseAdoLink(l).base : `https://${l}`).hostname]; } catch { return []; } }).filter(h => !isCloudAdo(h) && h !== 'github.com');
  const known = servers(before);
  found.push(...servers(after).filter(h => !known.includes(h)));
  const host = (url = '') => URL.parse(url.trim())?.host ?? '';
  for (const name of Object.keys(after)) {
    const id = name.match(/^API_(\d+)_URL$/)?.[1];
    if (!id || !host(after[name]) || host(after[name]) === host(before[name])) continue;
    if (['CERT', 'USERNAME', 'PASSWORD'].some(k => { const n = `API_${id}_${k}`; return before[n]?.trim() && after[n]?.trim() && !changed.has(n); })) found.push(host(after[name]));
  }
  const site = after.DD_SITE?.trim();
  if (site && site !== before.DD_SITE?.trim() && !/^(?:[\w-]+\.)*(?:datadoghq\.(?:com|eu)|ddog-gov\.com)$/i.test(site) && (after.DD_API_KEY || after.DD_APP_KEY)) found.push(site.slice(0, 100));
  return [...new Set(found)];
}
