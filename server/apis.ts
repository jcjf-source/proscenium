import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { isAbsolute, resolve } from 'node:path';
import { createSecureContext, type PeerCertificate, type SecureContextOptions, type TLSSocket } from 'node:tls';
import { longDate } from './domain.ts';
import type { ApiLogin, Check } from '../shared/types.ts';

/** A system the user tests, and how to sign in to it. Comes only from .env, so nothing in the app can point a login at another address. */
export interface ApiSystem { id: string; name: string; url: string; cert: string | null; key: string | null; certPassword: string | null; username: string | null; password: string | null }

const MOST = 20, TIMEOUT = 15_000, SOON = 30 * 86_400_000;

/** Reads API_1_URL, API_1_CERT and so on. Passwords keep their spaces. */
export function readSystems(env: Record<string, string | undefined>, home: string): ApiSystem[] {
  const file = (path: string | undefined) => (path?.trim() ? (isAbsolute(path.trim()) ? path.trim() : resolve(home, path.trim())) : null);
  return Array.from({ length: MOST }, (_, i) => i + 1).flatMap(n => {
    const get = (name: string) => env[`API_${n}_${name}`];
    if (!['URL', 'CERT', 'USERNAME', 'PASSWORD'].some(name => get(name)?.trim())) return [];
    return [{ id: String(n), name: get('NAME')?.trim() || `API ${n}`, url: get('URL')?.trim() ?? '', cert: file(get('CERT')), key: file(get('KEY')), certPassword: get('CERT_PASSWORD') || null, username: get('USERNAME')?.trim() || null, password: get('PASSWORD') || null }];
  });
}

class SetupError extends Error {
  readonly fix: string;
  constructor(message: string, fix: string) { super(message); this.fix = fix; }
}

function address({ id, url }: ApiSystem): URL {
  const parsed = URL.parse(url);
  if (!parsed || !/^https?:$/.test(parsed.protocol)) throw new SetupError(`API_${id}_URL is missing or isn’t a web address.`, 'Use one like https://api.test.example.com/v1/accounts');
  if (parsed.username || parsed.password) throw new SetupError(`API_${id}_URL has a login inside it.`, `Move it to API_${id}_USERNAME and API_${id}_PASSWORD.`);
  if (parsed.protocol === 'http:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(parsed.hostname)) throw new SetupError(`API_${id}_URL isn’t secure, so the login won’t be sent to it.`, 'Use an address that starts with https://');
  return parsed;
}

function credentials(system: ApiSystem): SecureContextOptions {
  const { id, cert, key, certPassword } = system;
  if (!cert) return {};
  const read = (path: string, name: string) => { try { return readFileSync(path); } catch { throw new SetupError(`The file in API_${id}_${name} can’t be opened: ${path}`, 'Check the path, and that you’re allowed to read the file.'); } };
  const bytes = read(cert, 'CERT');
  const pem = bytes.includes('-----BEGIN');
  if (pem && !key && !bytes.includes('PRIVATE KEY-----')) throw new SetupError('The certificate file has no private key in it.', `Put the key file’s path in API_${id}_KEY, or use a .pfx file, which has both.`);
  const options = { ...(pem ? { cert: bytes, key: key ? read(key, 'KEY') : bytes } : { pfx: bytes }), passphrase: certPassword ?? undefined };
  try { createSecureContext(options); } catch (e) {
    const reason = `${(e as NodeJS.ErrnoException).code} ${(e as Error).message}`;
    if (/mac verify|bad decrypt|password|passphrase|empty|interrupted/i.test(reason)) throw new SetupError('The certificate’s password is wrong or missing.', `Check API_${id}_CERT_PASSWORD. If it contains # or spaces, put quotes around it.`);
    if (/unsupported/i.test(reason)) throw new SetupError('The certificate file uses an old kind of encryption that can’t be read.', 'Export it again as a .pfx, choosing AES256-SHA256.');
    if (/key values mismatch/i.test(reason)) throw new SetupError('The private key doesn’t belong to this certificate.', `Check API_${id}_KEY.`);
    throw new SetupError('The certificate file can’t be read.', 'Use a .pfx or .p12 file, or .pem files.');
  }
  return options;
}

const parts = (s: ApiSystem) => [s.cert && 'certificate', s.username && 'username and password'].filter(Boolean).join(', ');

/** Checks the settings without contacting the system. */
export function inspect(system: ApiSystem): Check {
  const base = { id: `api-${system.id}`, group: 'APIs you test', label: system.name };
  try {
    const { host } = address(system);
    if (!!system.username !== !!system.password) throw new SetupError(`Only one of API_${system.id}_USERNAME and API_${system.id}_PASSWORD is set.`, 'Set both, or neither.');
    const options = credentials(system);
    if (options.cert) {
      const end = Date.parse(new X509Certificate(options.cert as Buffer).validTo);
      if (end < Date.now() + SOON) return { ...base, ...expiry(end) };
    }
    return { ...base, status: 'ok', detail: parts(system) ? `${host}, with a ${parts(system)}. Not contacted yet.` : `${host}, with no login.`, fix: 'Use Check connection on the API docs page to try it.' };
  } catch (e) {
    if (!(e instanceof SetupError)) throw e;
    return { ...base, status: 'fail', detail: e.message, fix: e.fix };
  }
}

function expiry(end: number): Pick<Check, 'status' | 'detail' | 'fix'> {
  const day = longDate(new Date(end).toISOString().slice(0, 10));
  return end < Date.now() ? { status: 'fail', detail: `The certificate ran out on ${day}.`, fix: 'Ask for a new one.' } : { status: 'warn', detail: `The certificate runs out on ${day}.`, fix: 'Ask for a new one before then.' };
}

/** What the page may know. Never a username or password. A file’s path appears only when it can’t be opened. */
export function describeLogin(system: ApiSystem): ApiLogin {
  const { status, detail, fix } = inspect(system);
  return { id: system.id, name: system.name, host: URL.parse(system.url)?.host ?? null, cert: !!system.cert, username: !!system.username, problem: status === 'ok' ? null : [detail, fix].filter(Boolean).join(' ') };
}

/** Makes one GET request with the login. Redirects aren't followed, as that could send the login elsewhere. */
export async function checkLogin(system: ApiSystem): Promise<Pick<Check, 'status' | 'detail' | 'fix'>> {
  const local = inspect(system);
  if (local.status === 'fail') return local;
  const url = address(system);
  try {
    const { status, end } = await new Promise<{ status: number; end: number | null }>((done, fail) => {
      const headers: Record<string, string> = { accept: 'application/json, */*' };
      if (system.username) headers.authorization = `Basic ${Buffer.from(`${system.username}:${system.password}`).toString('base64')}`;
      const req = (url.protocol === 'https:' ? https : http)(url, { ...credentials(system), headers, signal: AbortSignal.timeout(TIMEOUT) }, res => {
        const own = system.cert ? (res.socket as TLSSocket).getCertificate?.() as PeerCertificate | null : null;
        res.resume();
        res.destroy();
        done({ status: res.statusCode ?? 0, end: own?.valid_to ? Date.parse(own.valid_to) : null });
      });
      req.on('error', fail);
      req.end();
    });
    if (end && end < Date.now()) return expiry(end);
    if (status === 401 || status === 403) return { status: 'fail', detail: `${url.host} answered, but refused the login (${status}).`, fix: status === 401 ? 'Check the username and password. If this API signs in another way, such as with a token, Proscenium can’t do that yet.' : 'The login may be right but not allowed to open this address. Try another address in the API.' };
    if (end && end < Date.now() + SOON) return expiry(end);
    if (status >= 500) return { status: 'warn', detail: `${url.host} answered with an error of its own (${status}).`, fix: 'Try again later, or ask whoever runs it.' };
    if (status >= 300) return { status: 'warn', detail: `${url.host} answered ${status}, so the connection works, but this doesn’t show whether the login is accepted.`, fix: `Set API_${system.id}_URL to an address that only answers when signed in.` };
    return { status: 'ok', detail: `${url.host} answered ${status}.${end ? ` The certificate runs out on ${longDate(new Date(end).toISOString().slice(0, 10))}.` : ''}` };
  } catch (e) {
    const { code = '', name, message } = e as NodeJS.ErrnoException;
    if (name === 'TimeoutError' || name === 'AbortError') return { status: 'fail', detail: `${url.host} didn’t answer within ${TIMEOUT / 1000} seconds.`, fix: 'Check that you’re on the right network or VPN.' };
    if (/ENOTFOUND|EAI_AGAIN/.test(code)) return { status: 'fail', detail: `${url.host} can’t be found.`, fix: 'Check the address, and that you’re on the right network or VPN.' };
    if (/ALERT|SSLV3|TLSV1/i.test(code + message)) return { status: 'fail', detail: `${url.host} refused the ${system.cert ? 'certificate' : 'connection, and probably wants a certificate'}.`, fix: system.cert ? 'Check that it’s the certificate for this environment, and that they have been told to accept it.' : `Set API_${system.id}_CERT in .env.` };
    if (/CERT|SELF_SIGNED|UNABLE_TO|ALTNAME/.test(code)) return { status: 'fail', detail: `${url.host} has a certificate this computer doesn’t trust, so the login wasn’t sent.`, fix: 'Ask your IT team to install the certificate authority it uses.' };
    return { status: 'fail', detail: `Couldn’t connect to ${url.host}${code ? ` (${code})` : ''}.`, fix: 'Check the address, and that you’re on the right network or VPN.' };
  }
}
